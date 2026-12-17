import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { invalidateLLMConfig } from '../llm/config.js';

import { gradeTicket } from './engine.js';

const GRADE = { difficulty: 'easy', rationale: 'graded through LiteLLM', score: 2 };

async function body(request: IncomingMessage): Promise<string> {
  let text = '';
  for await (const chunk of request) text += String(chunk);
  return text;
}

test('ticket grading uses the LiteLLM route pi workers are configured with, with no personal login', async (t) => {
  const seen: Array<{ url?: string; auth?: string; model?: string }> = [];
  // A real OpenAI-compatible endpoint standing in for the LiteLLM proxy.
  const server = createServer(async (request, response) => {
    const sent = JSON.parse(await body(request)) as { model?: string };
    seen.push({ url: request.url, auth: request.headers.authorization, model: sent.model });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta: object, finish: string | null) =>
      `data: ${JSON.stringify({
        id: 'grade-1',
        object: 'chat.completion.chunk',
        created: 0,
        model: sent.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`;
    response.write(chunk({ role: 'assistant', content: JSON.stringify(GRADE) }, null));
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
          apiKey: 'GRADE_TEST_LITELLM_KEY',
          models: [{ id: 'other-model' }, { id: 'worker-model', cost: { input: 0.2 } }],
        },
      },
    }),
  );
  writeFileSync(
    path.join(agentDir, 'settings.json'),
    JSON.stringify({ defaultProvider: 'litellm', defaultModel: 'worker-model' }),
  );
  const saved = { ...process.env };
  Object.assign(process.env, {
    // No llm-config.json and no ~/.codex/auth.json: a clean standalone install.
    FARMSLOT_HOME: path.join(root, 'farmslot'),
    HOME: path.join(root, 'home'),
    PI_CODING_AGENT_DIR: agentDir,
    GRADE_TEST_LITELLM_KEY: 'synthetic-litellm-key',
  });
  for (const name of ['COPILOT_PROVIDER', 'COPILOT_MODEL', 'LITELLM_API_KEY', 'LITELLM_BASE_URL'])
    delete process.env[name];
  invalidateLLMConfig();
  t.after(() => {
    process.env = saved;
    invalidateLLMConfig();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const { grade } = await gradeTicket({
    source: 'manual',
    title: 'Button misaligned',
    description: 'The confirm button is 2px off.',
    acceptanceCriteria: [],
    affectedArea: '',
    stepsToReproduce: [],
    screenshots: [],
    labels: [],
  });

  assert.deepEqual(grade, { ...GRADE, modelRecommendation: 'sonnet' });
  assert.deepEqual(seen, [
    { url: '/v1/chat/completions', auth: 'Bearer synthetic-litellm-key', model: 'worker-model' },
  ]);
});
