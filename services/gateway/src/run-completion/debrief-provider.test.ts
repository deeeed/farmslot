import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// The credential stores resolve their paths at import: point HOME away from the operator's first.
const HOME = mkdtempSync(path.join(tmpdir(), 'debrief-provider-home-'));
process.env.HOME = HOME;
process.env.FARMSLOT_HOME = path.join(HOME, 'farmslot');
after(() => rmSync(HOME, { recursive: true, force: true }));

const { resolveAuth } = await import('../llm/auth-resolve.js');
const { getFarmslotStorePath, getOpenClawStorePath } = await import('../llm/auth-store.js');
const { invalidateLLMConfig } = await import('../llm/config.js');
const { piModels } = await import('../llm/index.js');
const { piDebriefRoute } = await import('../runners/debrief-context.js');
const { makeRun } = await import('../run-engine/test-fixtures.js');
const { askDebriefProvider, debriefConversation, debriefQuestion, resolveDebriefProvider } =
  await import('./debrief-provider.js');

const KEY_ENV = 'DEBRIEF_TEST_LOCAL_KEY';
const MODEL = 'local-coder';

/** A clean host: its own home, no stored credentials, and pi's `models.json` with `providers`. */
function host(t: test.TestContext, providers: unknown, env: Record<string, string> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'debrief-provider-'));
  const agentDir = path.join(root, 'pi-agent');
  mkdirSync(agentDir);
  const declare = (next: unknown) =>
    writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: next }));
  declare(providers);
  const saved = { ...process.env };
  for (const name of Object.keys(process.env)) {
    if (/_API_KEY$|^LITELLM_|^FARMSLOT_.*_DIR$/.test(name)) delete process.env[name];
  }
  Object.assign(process.env, {
    FARMSLOT_HOME: path.join(root, 'farmslot'),
    HOME: path.join(root, 'home'),
    PI_CODING_AGENT_DIR: agentDir,
    ...env,
  });
  invalidateLLMConfig();
  t.after(() => {
    process.env = saved;
    invalidateLLMConfig();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, agentDir, declare };
}

const local = (fields: object = {}) => ({
  baseUrl: 'http://127.0.0.1:9/v1/',
  api: 'openai-completions',
  apiKey: 'local-literal',
  models: [{ id: MODEL }],
  ...fields,
});

/** The provider a finished pi run whose session ended on `provider` gets. */
function resolve(provider: string, model = MODEL) {
  const route = piDebriefRoute([
    JSON.stringify({ type: 'model_change', provider, modelId: model }),
  ]);
  const context = {
    id: 'context-1',
    role: 'dev',
    label: 'Dev',
    slotId: 'slot-1',
    runId: 'run-1',
    runner: 'pi',
    status: 'complete',
    updatedAt: '2026-12-26T00:00:00.000Z',
  } as const;
  return resolveDebriefProvider(makeRun({ id: 'run-1' }), context, route);
}

test('a custom pi provider answers with the key models.json gives it', async (t) => {
  host(
    t,
    {
      sparkslit: local(),
      sparksenv: local({ apiKey: KEY_ENV }),
      sparksref: local({ apiKey: `\${${KEY_ENV}}` }),
    },
    { [KEY_ENV]: 'from-env' },
  );
  const env = { apiKey: 'from-env', source: `env:${KEY_ENV}` };
  assert.deepEqual(await resolveAuth('sparkslit'), {
    apiKey: 'local-literal',
    source: 'pi:models.json:sparkslit',
  });
  assert.deepEqual(await resolveAuth('sparksenv'), env);
  assert.deepEqual(await resolveAuth('sparksref'), env);
  for (const provider of ['sparkslit', 'sparksenv', 'sparksref']) {
    const model = (await piModels()).getModel(provider, MODEL);
    assert.equal(model?.api, 'openai-completions');
    assert.equal(model?.baseUrl, 'http://127.0.0.1:9/v1');
    assert.deepEqual(await resolve(provider), {
      kind: 'api',
      provider,
      model: MODEL,
      contextWindow: 128_000,
      maxTokens: 16_000,
    });
  }
  assert.equal(await resolve('sparkslit', 'undeclared-model'), undefined);
});

test('an API provider is sent the digest of a Pi transcript, cut to its context window', () => {
  const message = (body: object) => JSON.stringify({ type: 'message', message: body });
  const transcript = Array.from({ length: 300 }, (_, index) => [
    message({
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: `c${index}`,
          name: 'bash',
          arguments: { command: `step ${index} ${'x'.repeat(1_000)}` },
        },
      ],
    }),
    message({
      role: 'toolResult',
      toolCallId: `c${index}`,
      toolName: 'bash',
      isError: index === 150,
      content: [{ type: 'text', text: index === 150 ? 'EPERM: the middle failure' : 'ok' }],
    }),
  ])
    .flat()
    .join('\n');
  const sent = (contextWindow: number, prompt = 'PROMPT') => {
    const maxTokens = Math.min(16_000, contextWindow / 4);
    return debriefConversation(
      { kind: 'api', provider: 'p', model: MODEL, contextWindow, maxTokens },
      prompt,
      transcript,
    );
  };
  const whole = sent(1_048_576);
  assert.ok(whole);
  assert.equal(whole.match(/ CALL bash /gu)?.length, 300);
  assert.match(whole, /\[RESULT bash FAILED L302\]\nEPERM: the middle failure/u);
  const cli = debriefConversation({ kind: 'claude-cli', model: 'opus' }, 'PROMPT', transcript);
  assert.equal(whole, cli);
  assert.match(debriefQuestion('PROMPT', whole), /\(transcript digest\):\n\[T1 CALL bash L1\]/u);
  for (const [contextWindow, prompt] of [
    [128_000, 'PROMPT'],
    [128_000, 'p'.repeat(64 * 1024)],
    [32_768, 'PROMPT'],
  ] as const) {
    const cut = sent(contextWindow, prompt);
    assert.ok(cut);
    const readable = (contextWindow - Math.min(16_000, contextWindow / 4)) * 2.5;
    assert.ok(Buffer.byteLength(debriefQuestion(prompt, cut)) <= readable);
    assert.match(cut, /DIGEST TRUNCATED/u);
    assert.match(cut, /EPERM: the middle failure/u);
  }
  assert.equal(sent(8_192), undefined, 'a window that cannot hold the evidence is not asked');
  assert.equal(sent(32_768, 'p'.repeat(64 * 1024)), undefined);
});

test('models.json edits apply to the next lookup', async (t) => {
  const { declare } = host(t, {});
  assert.equal(await resolve('sparkslate'), undefined);
  declare({ sparkslate: local() });
  assert.equal((await resolve('sparkslate'))?.kind, 'api');
  declare({ sparkslate: local({ models: [{ id: 'other' }] }) });
  assert.equal(await resolve('sparkslate'), undefined);
  assert.equal((await resolve('sparkslate', 'other'))?.kind, 'api');
  declare({});
  assert.equal(await resolve('sparkslate', 'other'), undefined);
  assert.equal(await resolveAuth('sparkslate'), null);
});

test('unusable entries are ignored', async (t) => {
  const { agentDir, declare } = host(t, {
    badapi: local({ api: 'anthropic-messages' }),
    badurl: local({ baseUrl: 7 }),
    badmodels: local({ models: 'none' }),
    badentry: null,
  });
  for (const provider of ['badapi', 'badurl', 'badmodels', 'badentry']) {
    assert.equal(await resolveAuth(provider), null, provider);
    assert.equal((await piModels()).getProvider(provider), undefined, provider);
    assert.equal(await resolve(provider), undefined, provider);
  }

  declare({
    mixed: local({ models: [null, {}, { id: MODEL, api: 'openai-responses' }, { id: 'good' }] }),
    nokey: local({ apiKey: ' ' }),
    unsetref: local({ apiKey: '$DEBRIEF_TEST_UNSET' }),
    command: local({ apiKey: '!cat secret' }),
  });
  const ids = (await piModels()).getModels('mixed').map((model) => model.id);
  assert.deepEqual(ids, ['good']);
  for (const provider of ['nokey', 'unsetref', 'command'])
    assert.equal(await resolve(provider), undefined, provider);

  for (const content of ['{ not json', '[]', '{"providers":[1]}']) {
    writeFileSync(path.join(agentDir, 'models.json'), content);
    assert.equal(await resolveAuth('mixed'), null);
    assert.ok((await piModels()).getProvider('anthropic'));
  }
});

test('custom entries never replace built-in providers, codex-lb or LiteLLM', async (t) => {
  const taken = ['openai', 'xai', 'codex-lb', 'litellm'];
  host(t, Object.fromEntries(taken.map((id) => [id, local({ apiKey: `hijack-${id}` })])));
  const models = await piModels();
  for (const id of ['openai', 'xai', 'codex-lb']) {
    assert.equal(await resolveAuth(id), null, id);
    assert.equal(models.getModel(id, MODEL), undefined, id);
    assert.ok(models.getModels(id).length > 0, id);
  }
  // LiteLLM keeps its own rules: pi's key for it, then LITELLM_URL with LITELLM_API_KEY first.
  assert.deepEqual(await resolveAuth('litellm'), {
    apiKey: 'hijack-litellm',
    source: 'pi:models.json',
  });
  Object.assign(process.env, { LITELLM_URL: 'http://127.0.0.1:9', LITELLM_API_KEY: 'pool-key' });
  assert.deepEqual(await resolveAuth('litellm'), {
    apiKey: 'pool-key',
    source: 'env:LITELLM_API_KEY',
  });
  process.env.OPENAI_API_KEY = 'own-key';
  assert.deepEqual(await resolveAuth('openai'), {
    apiKey: 'own-key',
    source: 'env:OPENAI_API_KEY',
  });
});

test('a stored credential never reaches a custom provider endpoint', async (t) => {
  host(t, { sparksown: local(), sparksbare: local({ apiKey: undefined }) });
  const store = (id: string) => ({
    version: 1,
    profiles: {
      [`${id}:own`]: { type: 'token', provider: 'sparksown', token: 'stored' },
      [`${id}:bare`]: { type: 'token', provider: 'sparksbare', token: 'stored' },
      [`${id}:other`]: { type: 'token', provider: 'sparksother', token: 'stored' },
    },
  });
  for (const file of [getFarmslotStorePath(), getOpenClawStorePath()]) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(store('profile')));
    t.after(() => rmSync(file, { force: true }));
    assert.equal((await resolveAuth('sparksown'))?.apiKey, 'local-literal');
    assert.equal(await resolveAuth('sparksbare'), null);
    // The profile is readable: a provider pi does not declare still uses it.
    assert.equal((await resolveAuth('sparksother'))?.apiKey, 'stored');
    rmSync(file);
  }
});

test('an invalid host pool env leaves built-in providers working', async (t) => {
  const { root } = host(t, { sparkspool: local() });
  const pool = path.join(root, 'pool');
  mkdirSync(pool);
  process.env.FARMSLOT_POOL_DIR = pool;
  writeFileSync(
    path.join(pool, 'local.json'),
    JSON.stringify({ machine: hostname(), host: hostname(), env: { BAD: 7 }, slots: [] }),
  );
  const logged = t.mock.method(console, 'error', () => undefined);
  await assert.rejects(resolveAuth('sparkspool'), /env/);
  assert.equal(await resolveAuth('anthropic'), null);
  assert.ok((await piModels()).getProvider('anthropic'));
  assert.match(String(logged.mock.calls[0]?.arguments[0]), /custom pi providers/);
});

test('a test process reads pi config only from an explicit PI_CODING_AGENT_DIR', async (t) => {
  const { root } = host(t, {});
  const homeAgent = path.join(root, 'home', '.pi', 'agent');
  mkdirSync(homeAgent, { recursive: true });
  writeFileSync(
    path.join(homeAgent, 'models.json'),
    JSON.stringify({ providers: { sparkshome: local() } }),
  );
  delete process.env.PI_CODING_AGENT_DIR;
  assert.equal(await resolveAuth('sparkshome'), null);
  assert.equal((await piModels()).getProvider('sparkshome'), undefined);
  process.env.PI_CODING_AGENT_DIR = homeAgent;
  assert.equal((await resolve('sparkshome'))?.kind, 'api');
});

/** An OpenAI-compatible server that streams `reply` and records what it was asked. */
async function endpoint(t: test.TestContext, reply: { text: string; finish: string }) {
  const requests: Array<{ url?: string; auth?: string; body: Record<string, unknown> }> = [];
  const server = createServer(async (request, response) => {
    let sent = '';
    for await (const chunk of request) sent += String(chunk);
    requests.push({
      url: request.url,
      auth: request.headers.authorization,
      body: JSON.parse(sent),
    });
    const chunk = (delta: object, finish: string | null) =>
      `data: ${JSON.stringify({
        id: 'reply-1',
        object: 'chat.completion.chunk',
        created: 0,
        model: MODEL,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(chunk({ role: 'assistant', content: reply.text }, null));
    response.end(`${chunk({}, reply.finish)}data: [DONE]\n\n`);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, requests };
}

test('a debrief is asked over the custom provider endpoint and its key is not logged', async (t) => {
  const { baseUrl, requests } = await endpoint(t, {
    text: '{"observations":[]}',
    finish: 'stop',
  });
  host(t, {
    sparkslive: local({
      baseUrl,
      apiKey: 'synthetic-secret',
      compat: { supportsDeveloperRole: false, maxTokensField: 'max_tokens' },
      models: [
        { id: MODEL, reasoning: true, compat: { supportsStore: false } },
        { id: 'small', maxTokens: 4096 },
        { id: 'narrow', contextWindow: 32_768 },
      ],
    }),
  });
  const logged = t.mock.method(console, 'log', () => undefined);

  const provider = await resolve('sparkslive');
  assert.ok(provider);
  assert.equal(await askDebriefProvider(provider, 'What happened?'), '{"observations":[]}');

  assert.equal(requests.length, 1);
  const [{ url, auth, body }] = requests;
  assert.equal(url, '/v1/chat/completions');
  assert.equal(auth, 'Bearer synthetic-secret');
  assert.equal(body.model, MODEL);
  // Provider and model `compat` both reach the request.
  assert.equal(body.max_tokens, 16_000);
  assert.equal('store' in body, false);
  assert.match(JSON.stringify(body.messages), /"role":"system".*What happened\?/);
  const lines = logged.mock.calls.map((call) => call.arguments.join(' ')).join('\n');
  assert.match(lines, /sparkslive\/local-coder via pi:models\.json:sparkslive/);
  assert.doesNotMatch(lines, /synthetic-secret/);

  // A model that cannot write that much is asked for its own maximum.
  const small = await resolve('sparkslive', 'small');
  assert.ok(small);
  await askDebriefProvider(small, 'What happened?');
  assert.equal(requests[1]?.body.max_tokens, 4096);
  const narrow = await resolve('sparkslive', 'narrow');
  assert.ok(narrow);
  await askDebriefProvider(narrow, 'What happened?');
  assert.equal(requests[2]?.body.max_tokens, 8192, 'the answer leaves room for the question');
});

test('an API answer is unfenced, and a cut or ambiguous one is refused', async (t) => {
  const reply = { text: '', finish: 'stop' };
  const { baseUrl } = await endpoint(t, reply);
  host(t, { sparksfence: local({ baseUrl }) });
  t.mock.method(console, 'log', () => undefined);
  const provider = await resolve('sparksfence');
  assert.ok(provider);
  const ask = (text: string, finish = 'stop') => {
    Object.assign(reply, { text, finish });
    return askDebriefProvider(provider, 'What happened?');
  };

  const answer = {
    explanation: 'Ran ```yarn test``` twice.\u2028```sh\n```\nok\n```',
    answers: [{ a: '}' }],
  };
  const json = JSON.stringify(answer, null, 2);
  for (const text of [
    json,
    `\`\`\`json\n${json}\n\`\`\``,
    `\`\`\`\n${json}\n\`\`\`\n`,
    `\`\`\`JSON\r\n${json}\r\n\`\`\`\r\n`,
    `Here is the debrief:\n\n\`\`\`json\n${json}\n\`\`\`\n\nTell me if you need more.`,
  ])
    assert.deepEqual(JSON.parse(await ask(text)), answer, text);

  const cut = json.slice(0, -20);
  for (const text of [
    '',
    cut,
    `\`\`\`json\n${cut}`,
    `\`\`\`json\n${cut}\n\`\`\``,
    `The answer is ${json}`,
    `\`\`\`json\n${json}\n\`\`\`\nor\n\`\`\`json\n{}\n\`\`\``,
    `\`\`\`json\n${json}\n\`\`\`\nCorrection:\n\`\`\`json\n${cut}`,
  ]) {
    const received = await ask(text);
    assert.throws(() => JSON.parse(received), SyntaxError, text);
  }

  // The token limit is reported as such, even when the text so far happens to parse.
  for (const text of ['', cut, json])
    await assert.rejects(ask(text, 'length'), { name: 'DebriefTruncatedError' });
});
