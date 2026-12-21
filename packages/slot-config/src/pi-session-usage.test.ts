import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  type PiModelCostMetadata,
  readPiAssistantUsage,
  runSessionUsage,
} from './session-usage.js';

const fixture = fileURLToPath(new URL('../test/fixtures/pi-session.jsonl', import.meta.url));

test('Pi extraction keeps tokens but rejects unquoted LiteLLM SDK cost', async () => {
  const output = await runSessionUsage({
    repo: '',
    slotId: 'pi-test',
    action: 'total',
    forcedPath: fixture,
    forcedRunner: 'pi',
    environment: {},
  });
  assert.match(output, /turns=3\n/);
  assert.match(output, /input_tokens=8\n/);
  assert.match(output, /output_tokens=742\n/);
  assert.match(output, /cache_creation=38822\n/);
  assert.match(output, /cache_read=58613\n/);
  assert.match(output, /total_tokens=98185\n/);
  assert.doesNotMatch(output, /cost_usd=/);
  assert.match(output, /cost_reason=No verified model price/);
});

test('Pi without a price quote preserves missing cost and rejects absent usage', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-usage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'session.jsonl');
  const records = (await readFile(fixture, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  delete records[2].message.usage.cost;
  await writeFile(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  const output = await runSessionUsage({
    repo: '',
    slotId: 'pi-test',
    action: 'total',
    forcedPath: file,
    forcedRunner: 'pi',
    environment: {},
  });
  assert.doesNotMatch(output, /cost_usd=/);
  await writeFile(file, JSON.stringify(records[0]) + '\n');
  await assert.rejects(
    runSessionUsage({
      repo: '',
      slotId: 'pi-test',
      action: 'total',
      forcedPath: file,
      forcedRunner: 'pi',
      environment: {},
    }),
    /no assistant usage/,
  );
});

test('unknown provider pricing cannot turn Pi SDK placeholder zeros into a complete cost', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-pricing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'session.jsonl');
  const header = {
    type: 'custom',
    customType: 'farmslot-model-request',
    data: { provider: 'litellm', model: 'model', cost: null },
  };
  const message = {
    type: 'message',
    message: {
      role: 'assistant',
      provider: 'litellm',
      model: 'model',
      usage: {
        input: 100,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { total: 0, totalFromProvider: false },
      },
    },
  };
  const summarize = async (
    pricing: PiModelCostMetadata | null | undefined,
    usage: Record<string, unknown>,
  ) => {
    await writeFile(
      file,
      [
        JSON.stringify({ ...header, data: { ...header.data, cost: pricing } }),
        JSON.stringify({ ...message, message: { ...message.message, usage } }),
      ].join('\n') + '\n',
    );
    return runSessionUsage({
      repo: '',
      slotId: 'pi-pricing',
      action: 'total',
      forcedPath: file,
      forcedRunner: 'pi',
      environment: {},
    });
  };
  assert.doesNotMatch(await summarize(null, message.message.usage), /cost_usd=/);
  const free = { input: 0, output: 0, cacheRead: null, cacheWrite: null };
  assert.match(await summarize(free, message.message.usage), /cost_usd=0\.0000/);
  assert.doesNotMatch(
    await summarize(free, { ...message.message.usage, cacheRead: 20 }),
    /cost_usd=/,
  );
  assert.match(
    await summarize(null, {
      ...message.message.usage,
      cost: { total: 0, totalFromProvider: true },
    }),
    /cost_usd=0\.0000/,
  );
  assert.match(
    await summarize(null, {
      ...message.message.usage,
      cost: { total: 0.0176, totalFromProvider: true },
    }),
    /cost_usd=0\.0176/,
  );
  assert.doesNotMatch(await summarize(undefined, message.message.usage), /cost_usd=/);
  assert.match(
    await summarize(undefined, { ...message.message.usage, cost: { total: 0.0176 } }),
    /cost_usd=0\.0176/,
  );
  const paid = { input: 2, output: 8, cacheRead: null, cacheWrite: null };
  assert.doesNotMatch(await summarize(paid, message.message.usage), /cost_usd=/);
  assert.match(
    await summarize(paid, { ...message.message.usage, cost: { total: 0.00028 } }),
    /cost_usd=0\.0002800000/,
  );
  const noUsage = { ...message.message.usage, input: 0, output: 0 };
  assert.doesNotMatch(await summarize(paid, noUsage), /cost_usd=/);
  assert.match(
    await summarize(paid, { ...noUsage, cost: { total: 0, totalFromProvider: true } }),
    /cost_usd=0\.0000/,
  );
  assert.doesNotMatch(
    await summarize(paid, { ...message.message.usage, cacheRead: 20, cost: { total: 0.00028 } }),
    /cost_usd=/,
  );
  const { cost: _cost, ...unpricedUsage } = message.message.usage;
  assert.doesNotMatch(await summarize(paid, unpricedUsage), /cost_usd=/);
  const tiered = { ...paid, input: null, tiers: [{ ...paid, input: 4, inputTokensAbove: 200000 }] };
  assert.doesNotMatch(
    await summarize(tiered, { ...message.message.usage, input: 200000, cost: { total: 0.8 } }),
    /cost_usd=/,
  );
  assert.match(
    await summarize(tiered, { ...message.message.usage, input: 200001, cost: { total: 0.800084 } }),
    /cost_usd=0\.8000840000/,
  );
  assert.doesNotMatch(
    await summarize(
      { ...paid, reasoningOutput: 20 },
      { ...message.message.usage, cost: { total: 0.00028 } },
    ),
    /cost_usd=/,
  );
  assert.doesNotMatch(
    await summarize(
      { ...paid, cacheWrite1h: 0.2 },
      { ...message.message.usage, cacheWrite: 20, cacheWrite1h: 20, cost: { total: 0.00036 } },
    ),
    /cost_usd=/,
  );
  assert.match(
    await summarize(
      { ...paid, cacheWrite1h: 4 },
      { ...message.message.usage, cacheWrite: 20, cacheWrite1h: 20, cost: { total: 0.00036 } },
    ),
    /cost_usd=0\.0003600000/,
  );
});

test('a tmux Pi receipt quotes gateway LiteLLM rates only through the request entry it answers', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-route-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'session.jsonl');
  const gateway = 'sha256:gateway-endpoint';
  // Pi's own catalog rates for the request; the SDK total below is quoted from them.
  const catalog = { input: 0.15, output: 0.5, cacheRead: 0, cacheWrite: 0 };
  const request = (id: string, endpoint?: string) => ({
    type: 'custom',
    customType: 'farmslot-model-request',
    id,
    parentId: 'u1',
    data: {
      provider: 'litellm',
      model: 'glm',
      cost: catalog,
      ...(endpoint ? { endpoint } : {}),
    },
  });
  const turn = (
    id: string,
    parentId: string,
    cost: Record<string, unknown> = { total: 0.0002 },
  ) => ({
    type: 'message',
    id,
    parentId,
    message: {
      role: 'assistant',
      provider: 'litellm',
      model: 'glm',
      stopReason: 'stop',
      usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost },
    },
  });
  const user = { type: 'message', id: 'u1', parentId: null, message: { role: 'user' } };
  // Gateway rates differ from Pi's catalog, so a quote shows which list priced the turn.
  const route = {
    endpointId: gateway,
    prices: new Map<string, PiModelCostMetadata>([
      ['glm', { input: 1, output: 2, cacheRead: null, cacheWrite: null }],
    ]),
  };
  const summarize = async (records: unknown[], options: Record<string, unknown>) => {
    await writeFile(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
    return runSessionUsage({
      repo: '',
      slotId: 'pi-route',
      action: 'total',
      forcedPath: file,
      forcedRunner: 'pi',
      environment: {},
      ...options,
    });
  };
  const bound = [user, request('r1', gateway), turn('a1', 'r1')];
  // Matched: the request entry recorded the gateway's endpoint. (1000 * 1 + 100 * 2) / 1e6.
  assert.match(await summarize(bound, { liteLlmRoute: route }), /cost_usd=0\.0012000000/);
  // Wrong route: the request went to another endpoint. Tokens kept, cost unpriced.
  const wrong = await summarize([user, request('r1', 'sha256:other'), turn('a1', 'r1')], {
    liteLlmRoute: route,
  });
  assert.match(wrong, /total_tokens=1100/);
  assert.doesNotMatch(wrong, /cost_usd=/);
  // Unsupported: no request entry (Pi's own route, outside the Farmslot catalog), or one without
  // an endpoint digest (an older extension).
  for (const records of [
    [user, turn('a1', 'u1')],
    [user, request('r1'), turn('a1', 'r1')],
  ]) {
    const unpriced = await summarize(records, { liteLlmRoute: route });
    assert.match(unpriced, /total_tokens=1100/);
    assert.doesNotMatch(unpriced, /cost_usd=/);
  }
  // Mixed: one bound turn and one unsupported turn leave the receipt unpriced.
  assert.doesNotMatch(
    await summarize([...bound, turn('a2', 'a1')], { liteLlmRoute: route }),
    /cost_usd=/,
  );
  // A provider-reported charge is kept on any route.
  assert.match(
    await summarize([user, turn('a1', 'u1', { total: 0.0042, totalFromProvider: true })], {
      liteLlmRoute: route,
    }),
    /cost_usd=0\.0042000000/,
  );
  for (const stopReason of ['error', 'aborted', undefined]) {
    const reply = turn('a1', 'r1');
    const failed = await summarize(
      [user, request('r1', gateway), { ...reply, message: { ...reply.message, stopReason } }],
      { liteLlmRoute: route },
    );
    assert.match(failed, /total_tokens=1100/);
    assert.doesNotMatch(failed, /^cost_usd=/m);
  }
  // A request that failed before any response (f0d9f67e: a Cloudflare 520) or was cleanly aborted
  // before any content or tokens arrived has no content and no usage: nothing was billed, so it
  // neither adds cost nor leaves the session unpriced.
  const empty = (stopReason: string, content: unknown[] = []) => ({
    type: 'message',
    id: 'a2',
    parentId: 'r2',
    message: {
      role: 'assistant',
      provider: 'litellm',
      model: 'glm',
      stopReason,
      content,
      errorMessage: '520 Error 520: Web server is returning an unknown error',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { total: 0 },
      },
    },
  });
  for (const stopReason of ['error', 'aborted']) {
    for (const options of [{ liteLlmRoute: route }, { liteLlmPrices: route.prices }]) {
      const priced = await summarize(
        [...bound, request('r2', gateway), empty(stopReason)],
        options,
      );
      assert.match(priced, /cost_usd=0\.0012000000/);
      assert.match(priced, /turns=2\n/);
      assert.match(priced, /total_tokens=1100\n/);
    }
  }
  // A local provider's failed or aborted turn is still not a priced zero.
  for (const stopReason of ['error', 'aborted']) {
    const local = empty(stopReason);
    const localOnly = await summarize(
      [user, { ...local, parentId: 'u1', message: { ...local.message, provider: 'ollama' } }],
      { liteLlmPrices: route.prices },
    );
    assert.doesNotMatch(localOnly, /^cost_usd=/m);
    assert.match(localOnly, /cost_reason=local, unpriced/);
  }
  // An error or abort after streaming began (non-empty content) may still have been billed: the
  // verified turns keep their cost, and the turn whose usage never arrived is reported beside it.
  for (const stopReason of ['aborted', 'error']) {
    const partial = empty(stopReason, [{ type: 'thinking', thinking: 'partial' }]);
    for (const options of [{ liteLlmRoute: route }, { liteLlmPrices: route.prices }]) {
      const priced = await summarize([...bound, request('r2', gateway), partial], options);
      assert.match(priced, /^cost_usd=0\.0012000000$/m);
      assert.match(priced, /^unmetered_turns=1$/m);
      assert.doesNotMatch(priced, /cost_reason=/);
    }
    // Without a single metered turn there is no cost to report, least of all $0.
    const alone = await summarize([user, request('r2', gateway), partial], { liteLlmRoute: route });
    assert.doesNotMatch(alone, /^cost_usd=/m);
    assert.match(alone, /cost_reason=Every turn was interrupted/);
    // The same holds for what was added since a snapshot of priced turns.
    const since = { liteLlmRoute: route, slotId: `pi-since-${stopReason}` };
    await summarize(bound, { ...since, action: 'snapshot' });
    const added = await summarize([...bound, request('r2', gateway), partial], {
      ...since,
      action: 'report',
    });
    assert.match(added, /^unmetered_turns=1$/m);
    assert.doesNotMatch(added, /^cost_usd=/m);
    assert.match(added, /cost_reason=Every turn was interrupted/);
    // A turn with tokens and no verified price still voids the session's cost.
    const unpriced = await summarize(
      [...bound, request('r3', 'sha256:other'), turn('a3', 'r3'), request('r2', gateway), partial],
      { liteLlmRoute: route },
    );
    assert.doesNotMatch(unpriced, /^cost_usd=/m);
    assert.match(unpriced, /cost_reason=No verified model price/);
  }
  const charged = turn('a1', 'u1', { total: 0.0042, totalFromProvider: true });
  for (const options of [{ liteLlmRoute: route }, { liteLlmPrices: new Map() }]) {
    const mixed = await summarize([user, charged, turn('a2', 'a1')], options);
    assert.match(mixed, /total_tokens=2200/);
    assert.match(mixed, /^provider_reported_cost_usd=0\.0042000000$/m);
    assert.doesNotMatch(mixed, /^cost_usd=/m);
  }
  // Native and local tmux receipts keep their accounting without a route binding.
  assert.match(
    await summarize([user, request('r1', 'sha256:other'), turn('a1', 'r1')], {
      liteLlmPrices: route.prices,
    }),
    /cost_usd=0\.0012000000/,
  );
});

test('Pi trailing empty aborted turn keeps verified LiteLLM session cost while guarding partial/local aborts', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-aborted-zero-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'session.jsonl');
  const gatewayPrices = new Map<string, PiModelCostMetadata>([
    ['glm', { input: 1, output: 2, cacheRead: null, cacheWrite: null }],
  ]);
  const makeAborted = (overrides: {
    provider?: string;
    content?: unknown[];
    usage?: Record<string, unknown>;
  }) => ({
    type: 'message',
    id: 'a-abort',
    parentId: 'a1',
    message: {
      role: 'assistant',
      provider: overrides.provider ?? 'litellm',
      model: 'glm',
      stopReason: 'aborted',
      content: overrides.content ?? [],
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { total: 0 },
        ...overrides.usage,
      },
    },
  });

  // 1. A Pi LiteLLM session ending with an empty aborted turn retains the verified sum of priced turns.
  const pricedTurn1 = {
    type: 'message',
    id: 'a1',
    parentId: 'u1',
    message: {
      role: 'assistant',
      provider: 'litellm',
      model: 'glm',
      stopReason: 'toolUse',
      content: [{ type: 'toolCall', id: 'tc1', name: 'bash' }],
      usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
    },
  };
  const pricedTurn2 = {
    type: 'message',
    id: 'a2',
    parentId: 'a1',
    message: {
      role: 'assistant',
      provider: 'litellm',
      model: 'glm',
      stopReason: 'stop',
      content: [{ type: 'text', text: 'done' }],
      usage: { input: 2000, output: 500, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
    },
  };
  await writeFile(
    file,
    [pricedTurn1, pricedTurn2, makeAborted({})].map((record) => JSON.stringify(record)).join('\n') +
      '\n',
  );
  const summary = await runSessionUsage({
    repo: '',
    slotId: 'pi-aborted-zero',
    action: 'total',
    forcedPath: file,
    forcedRunner: 'pi',
    environment: {},
    liteLlmPrices: gatewayPrices,
  });
  // (1000*1 + 100*2 + 2000*1 + 500*2) / 1e6 = 0.0042
  assert.match(summary, /cost_usd=0\.0042000000/);
  assert.match(summary, /turns=3\n/);
  assert.match(summary, /total_tokens=3600\n/);
  assert.doesNotMatch(summary, /cost_reason=/);

  // 2. An aborted turn with non-empty content OR nonzero tokens is NEVER treated as $0.
  const partialContent = readPiAssistantUsage(
    makeAborted({ content: [{ type: 'text', text: 'partial output' }] }),
    undefined,
    gatewayPrices,
  );
  assert.equal(partialContent?.costUsd, null);
  assert.equal(partialContent?.unmetered, true);

  for (const tokenField of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
    const nonzeroTokens = readPiAssistantUsage(
      makeAborted({ usage: { [tokenField]: 10, totalTokens: 10 } }),
    );
    assert.equal(nonzeroTokens?.costUsd, null);
    assert.notEqual(nonzeroTokens?.costUsd, 0);
    assert.equal(nonzeroTokens?.unmetered, undefined);
  }

  // 3. A local provider empty aborted turn stays unpriced (null).
  for (const provider of ['ollama', 'sparks', 'localsparks', 'lmstudio']) {
    const localAborted = readPiAssistantUsage(makeAborted({ provider }), undefined, gatewayPrices);
    assert.equal(localAborted?.costUsd, null);
    assert.equal(localAborted?.costReason, 'local, unpriced');
  }
});

test('remote route-bound Pi transcript without request entries prices when static models.json matches endpoint', async (t) => {
  const { liteLlmEndpointId } =
    await import('@farmslot/agent-runtime/scripts/litellm-endpoint.cjs');
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-static-route-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'session.jsonl');
  const agentDir = path.join(root, 'pi-agent');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(agentDir, { recursive: true });
  const endpointUrl = 'https://gateway.example/v1';
  await writeFile(
    path.join(agentDir, 'models.json'),
    JSON.stringify({ providers: { litellm: { baseUrl: endpointUrl } } }),
  );
  await writeFile(
    file,
    [
      { type: 'message', id: 'u1', parentId: null, message: { role: 'user' } },
      {
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        message: {
          role: 'assistant',
          provider: 'litellm',
          model: 'responses-fixture',
          stopReason: 'toolUse',
          usage: {
            input: 1000,
            output: 200,
            cacheRead: 10_000,
            cacheWrite: 1000,
            cost: { input: 0.002, output: 0.002, cacheRead: 0.001, cacheWrite: 0, total: 0.005 },
          },
        },
      },
    ]
      .map((record) => JSON.stringify(record))
      .join('\n') + '\n',
  );
  const route = {
    endpointId: liteLlmEndpointId(endpointUrl)!,
    prices: new Map<string, PiModelCostMetadata>([
      ['responses-fixture', { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }],
    ]),
  };
  // Matching static models.json endpoint: (1000*2 + 200*10 + 10000*0.1 + 1000*2.5) / 1e6 = 0.0075
  const priced = await runSessionUsage({
    repo: '',
    slotId: 'pi-static-route',
    action: 'total',
    forcedPath: file,
    forcedRunner: 'pi',
    environment: { PI_CODING_AGENT_DIR: agentDir },
    liteLlmPrices: new Map(),
    liteLlmRoute: route,
  });
  assert.match(priced, /cost_usd=0\.0075000000/);
  assert.doesNotMatch(priced, /cost_reason=/);

  // Different static endpoint stays strictly unpriced.
  await writeFile(
    path.join(agentDir, 'models.json'),
    JSON.stringify({ providers: { litellm: { baseUrl: 'https://other-gateway.example/v1' } } }),
  );
  const mismatch = await runSessionUsage({
    repo: '',
    slotId: 'pi-static-route',
    action: 'total',
    forcedPath: file,
    forcedRunner: 'pi',
    environment: { PI_CODING_AGENT_DIR: agentDir },
    liteLlmPrices: new Map(),
    liteLlmRoute: route,
  });
  assert.doesNotMatch(mismatch, /cost_usd=/);
  assert.match(mismatch, /cost_reason=No verified model price/);
});
