import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import type { AgentContext, NativeWorkerSessionBinding, Run } from '@farmslot/protocol';
import { emptyIncrementalSessionUsageState } from '@farmslot/slot-config';

import { makeRun } from '../methods/run/test-fixtures.js';

import { getRunnerSessionUsageProvider } from './registry.js';
import { antigravitySessionUsageProvider } from './session-usage-provider.js';

test('Claude provider accumulates assistant usage records', () => {
  const provider = getRunnerSessionUsageProvider('claude');
  assert.ok(provider);
  const state = provider.applyRecord(emptyIncrementalSessionUsageState(), {
    type: 'assistant',
    message: {
      usage: {
        input_tokens: 4,
        output_tokens: 3,
        cache_creation_input_tokens: 2,
        cache_read_input_tokens: 1,
      },
    },
  });
  assert.equal(state.turns, 1);
  assert.equal(state.totalTokens, 10);
});

test('Codex provider uses cumulative token events and assistant turns', () => {
  const provider = getRunnerSessionUsageProvider('codex');
  assert.ok(provider);
  let state = provider.applyRecord(emptyIncrementalSessionUsageState(), {
    type: 'response_item',
    payload: { type: 'message', role: 'assistant' },
  });
  state = provider.applyRecord(state, {
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: 8, output_tokens: 5, total_tokens: 13 } },
    },
  });
  assert.equal(state.turns, 1);
  assert.equal(state.totalTokens, 13);
});

test('Antigravity provider counts each journal turn once from its reported ACP usage', () => {
  const provider = getRunnerSessionUsageProvider('antigravity');
  assert.equal(provider?.id, 'native-journal');
  assert.ok(provider);
  const turn = (usage?: object) => ({
    event: { type: 'turn.completed', status: 'completed', ...(usage ? { usage } : {}) },
  });
  let state = provider.applyRecord(emptyIncrementalSessionUsageState(), {
    event: { type: 'tool.started', tool: { name: 'read_file' } },
  });
  state = provider.applyRecord(
    state,
    turn({
      tokens: {
        inputTokens: 16107,
        outputTokens: 271,
        cachedReadTokens: 11676,
        cachedWriteTokens: 0,
        thoughtTokens: 173,
        totalTokens: 28054,
      },
    }),
  );
  state = provider.applyRecord(state, turn());
  assert.equal(state.turns, 2);
  assert.equal(state.inputTokens, 16107);
  assert.equal(state.outputTokens, 271);
  assert.equal(state.cacheRead, 11676);
  assert.equal(state.totalTokens, 28054);
});

test('unsupported runners have no session-usage provider', () => {
  assert.equal(getRunnerSessionUsageProvider('grok'), null);
  assert.equal(getRunnerSessionUsageProvider('scripted'), null);
});

test('Pi provider counts per-message usage from a sanitized real session without double-counting caches', () => {
  const provider = getRunnerSessionUsageProvider('pi');
  assert.ok(provider);
  assert.equal(provider.restatesSessionTotals, false);
  let state = emptyIncrementalSessionUsageState();
  const fixture = readFileSync(
    new URL('../../../../packages/slot-config/test/fixtures/pi-session.jsonl', import.meta.url),
    'utf8',
  );
  for (const line of fixture.trim().split('\n'))
    state = provider.applyRecord(state, JSON.parse(line));
  assert.equal(state.turns, 3);
  assert.equal(state.inputTokens, 8);
  assert.equal(state.outputTokens, 742);
  assert.equal(state.cacheRead, 58613);
  assert.equal(state.cacheCreation, 38822);
  assert.equal(state.totalTokens, 98185);
});

test('Claude provider ignores repeated blocks of a real message across samples', () => {
  const provider = getRunnerSessionUsageProvider('claude');
  assert.ok(provider);
  const records = readFileSync(
    new URL(
      '../../../../packages/slot-config/test/fixtures/claude-multi-block.jsonl',
      import.meta.url,
    ),
    'utf8',
  )
    .trim()
    .split('\n');
  let state = emptyIncrementalSessionUsageState();
  for (const line of records) state = provider.applyRecord(state, JSON.parse(line));
  assert.equal(state.turns, 2);
  assert.equal(state.totalTokens, 112772);
  assert.equal(provider.applyRecord(state, JSON.parse(records[0])).turns, 2);
});

test('antigravitySessionUsageProvider.recoverSessions resolves native worker journal paths', async () => {
  const nativeSession: NativeWorkerSessionBinding = {
    sessionId: 'sess-agy-1',
    executionNodeId: 'macwork',
    ownerPrincipalId: 'owner',
    leaseId: 'lease-agy-1',
    commandId: 'command-agy-1',
    stateDirectory: '/tmp/farmslot/native-sessions/nodes/macwork/workers/owner/sess-agy-1',
  };
  const worker: AgentContext = {
    id: 'dev',
    role: 'dev',
    label: 'Worker',
    status: 'complete',
    slotId: 'slot-1',
    runId: 'run-1',
    runner: 'antigravity',
    runnerSessionId: 'conv-agy-worker-1',
    nativeSession,
  };
  const run: Run = {
    ...makeRun({
      flowType: 'dev',
      slotId: 'slot-1',
      agentContexts: [worker],
      metrics: {
        nudgeCount: 0,
        model: 'gemini-4-neon-high',
        runner: 'antigravity',
        runnerSessionId: null,
        runnerSessionPath: null,
      },
    }),
    transport: 'native',
  };
  const recovered = await antigravitySessionUsageProvider.recoverSessions(run);
  assert.deepEqual(recovered, [
    {
      contextId: 'dev',
      runnerSessionId: 'conv-agy-worker-1',
      runnerSessionPath: '/tmp/farmslot/native-sessions/nodes/macwork/sessions/sess-agy-1.journal',
    },
  ]);
});
