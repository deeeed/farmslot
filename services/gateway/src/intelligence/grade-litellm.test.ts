import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { RunTicketData } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { getLLMConfig, invalidateLLMConfig } from '../llm/config.js';
import { resolveTier } from '../llm/index.js';
import { readLiteLlmRoute } from '../llm/litellm.js';

import { generateSummary, gradeTicket } from './engine.js';
import { resolveIntelligenceTarget } from './intelligence-target.js';

const REPLY = {
  difficulty: 'easy',
  rationale: 'graded through LiteLLM',
  score: 2,
  summary: 'Align the confirm button',
  branchSlug: 'align-confirm-button',
};
const TICKET: RunTicketData = {
  source: 'manual',
  title: 'Button misaligned',
  description: 'The confirm button is 2px off.',
  acceptanceCriteria: [],
  affectedArea: '',
  stepsToReproduce: [],
  screenshots: [],
  labels: [],
};

async function body(request: IncomingMessage): Promise<string> {
  let text = '';
  for await (const chunk of request) text += String(chunk);
  return text;
}

interface Host {
  /** `settings.json` picks this LiteLLM model as pi's default. */
  piDefault?: string;
  /** pi's own key in `models.json`; defaults to the name of an env variable holding it. */
  piKey?: string;
  env?: Record<string, string>;
  /** A stored credential for the gateway's default provider. */
  defaultProviderCredential?: boolean;
}

type Seen = Array<{ url?: string; auth?: string; model?: string }>;

/** A clean host with a real OpenAI-compatible endpoint standing in for the LiteLLM proxy. */
async function host(t: test.TestContext, options: Host): Promise<Seen> {
  const seen: Seen = [];
  const server = createServer(async (request, response) => {
    const sent = JSON.parse(await body(request)) as { model?: string };
    seen.push({ url: request.url, auth: request.headers.authorization, model: sent.model });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta: object, finish: string | null) =>
      `data: ${JSON.stringify({
        id: 'reply-1',
        object: 'chat.completion.chunk',
        created: 0,
        model: sent.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`;
    response.write(chunk({ role: 'assistant', content: JSON.stringify(REPLY) }, null));
    response.write(chunk({}, 'stop'));
    response.end('data: [DONE]\n\n');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const root = mkdtempSync(path.join(tmpdir(), 'grade-litellm-'));
  const agentDir = path.join(root, 'pi-agent');
  mkdirSync(agentDir);
  mkdirSync(path.join(root, 'home'));
  const { port } = server.address() as AddressInfo;
  writeFileSync(
    path.join(agentDir, 'models.json'),
    JSON.stringify({
      providers: {
        litellm: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: 'openai-completions',
          apiKey: options.piKey ?? 'GRADE_TEST_LITELLM_KEY',
          models: [{ id: 'other-model' }, { id: 'worker-model', cost: { input: 0.2 } }],
        },
      },
    }),
  );
  if (options.piDefault) {
    writeFileSync(
      path.join(agentDir, 'settings.json'),
      JSON.stringify({ defaultProvider: 'litellm', defaultModel: options.piDefault }),
    );
  }
  const saved = { ...process.env };
  const names = ['COPILOT_PROVIDER', 'COPILOT_MODEL', 'LITELLM_API_KEY', 'LITELLM_BASE_URL'];
  for (const name of [...names, 'LITELLM_URL']) delete process.env[name];
  Object.assign(process.env, {
    // No llm-config.json and no ~/.codex/auth.json: a clean standalone install.
    FARMSLOT_HOME: path.join(root, 'farmslot'),
    HOME: path.join(root, 'home'),
    PI_CODING_AGENT_DIR: agentDir,
    GRADE_TEST_LITELLM_KEY: 'synthetic-litellm-key',
    ...options.env,
  });
  if (options.defaultProviderCredential) {
    const config = currentFarmPaths('node').config;
    mkdirSync(config, { recursive: true });
    const profile = { type: 'token', provider: getLLMConfig().defaultProvider, token: 'stored' };
    writeFileSync(
      path.join(config, 'auth-profiles.json'),
      JSON.stringify({ version: 1, profiles: { 'default-provider:default': profile } }),
    );
  }
  invalidateLLMConfig();
  t.after(() => {
    process.env = saved;
    invalidateLLMConfig();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  return seen;
}

test('a standalone install grades and summarizes through pi LiteLLM default, nothing else moves', async (t) => {
  const seen = await host(t, { piDefault: 'worker-model' });
  const cfg = getLLMConfig();

  const { grade } = await gradeTicket(TICKET);
  const summary = await generateSummary(TICKET, 'fix-bug');

  assert.deepEqual(grade, {
    difficulty: 'easy',
    rationale: 'graded through LiteLLM',
    score: 2,
    modelRecommendation: 'sonnet',
  });
  assert.equal(summary.summary, 'Align the confirm button');
  const request = {
    url: '/v1/chat/completions',
    auth: 'Bearer synthetic-litellm-key',
    model: 'worker-model',
  };
  assert.deepEqual(seen, [request, request]);
  // Copilot, improvement and every other caller keep the gateway default provider.
  assert.notEqual(cfg.defaultProvider, 'litellm');
  assert.equal(getLLMConfig().defaultProvider, cfg.defaultProvider);
  assert.notEqual(resolveTier(cfg.defaultProvider, cfg.improvementModel), 'standard');
});

test('a host whose default provider has a credential never switches to LiteLLM', async (t) => {
  const seen = await host(t, { piDefault: 'worker-model', defaultProviderCredential: true });
  const cfg = getLLMConfig();

  assert.deepEqual(await resolveIntelligenceTarget(cfg), {
    provider: cfg.defaultProvider,
    model: cfg.intelligenceModel,
  });
  assert.notEqual(cfg.defaultProvider, 'litellm');
  assert.deepEqual(seen, []);
});

test('a pi LiteLLM catalog without a pi default model picks no model and keeps the default', async (t) => {
  await host(t, {});
  const cfg = getLLMConfig();

  const route = readLiteLlmRoute();
  assert.equal(route?.models.length, 2);
  assert.equal(route?.defaultModel, undefined);
  assert.deepEqual(await resolveIntelligenceTarget(cfg), {
    provider: cfg.defaultProvider,
    model: cfg.intelligenceModel,
  });
});

test('requests carry the key bound to the endpoint, not a stray gateway LITELLM_API_KEY', async (t) => {
  const seen = await host(t, {
    piDefault: 'worker-model',
    piKey: 'pi-owned-key',
    env: { LITELLM_API_KEY: 'wrong-gateway-key' },
  });

  await gradeTicket(TICKET);

  assert.deepEqual(
    seen.map((request) => request.auth),
    ['Bearer pi-owned-key'],
  );
});
