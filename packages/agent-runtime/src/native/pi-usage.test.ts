import assert from 'node:assert/strict';
import test from 'node:test';

import { parsePiAssistantUsage } from './pi-usage.js';

const turn = (provider: string, cost: Record<string, unknown>) =>
  parsePiAssistantUsage(
    {
      provider,
      model: 'deepseek-v4p1-flash-1214',
      usage: { input: 266_381, output: 69_164, cacheRead: 25_415_616, cacheWrite: 0, cost },
    },
    undefined,
    undefined,
    undefined,
  )?.usage;

test('a LiteLLM turn Pi priced from its models.json is an estimate unless LiteLLM charged it', () => {
  const quoted = turn('litellm', { total: 0.233949246 });
  assert.equal(quoted?.costUsd, 0.233949246);
  assert.equal(quoted?.costEstimated, true);
  assert.equal(quoted?.cacheReadTokens, 25_415_616);

  const charged = turn('litellm', { total: 0.157702398, totalFromProvider: true });
  assert.equal(charged?.costEstimated, undefined);
  assert.equal(turn('openai', { total: 0.2 })?.costEstimated, undefined);
  // No cost at all leaves nothing to call an estimate.
  assert.equal(turn('litellm', { total: 0 })?.costEstimated, undefined);
  const aborted = parsePiAssistantUsage(
    { provider: 'litellm', usage: { input: 0, output: 0, cost: { total: 0 } } },
    undefined,
    undefined,
    undefined,
  )?.usage;
  assert.equal(aborted?.costUsd, 0);
  assert.equal(aborted?.costEstimated, undefined, 'an aborted turn quotes nothing');
});
