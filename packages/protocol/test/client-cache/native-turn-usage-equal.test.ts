import assert from 'node:assert/strict';
import test from 'node:test';

import {
  nativeTimeline,
  sameNativeHistoryIdentity,
  sameTurnUsage,
} from '../../src/client-cache/native-history.js';
import type {
  NativeSessionEvent,
  NativeSessionReadResult,
  NativeTurnUsage,
} from '../../src/rpc/native-session.js';

function baseUsage(overrides: Partial<NativeTurnUsage> = {}): NativeTurnUsage {
  return {
    inputTokens: 1200,
    outputTokens: 340,
    reasoningTokens: 80,
    cacheReadTokens: 500,
    cacheWriteTokens: 100,
    costUsd: 0.012,
    tokensPerSecond: 42.5,
    elapsedMs: 8000,
    local: false,
    tokens: {
      inputTokens: 1200,
      outputTokens: 340,
      totalTokens: 1540,
      cachedReadTokens: 500,
      cachedWriteTokens: 100,
      thoughtTokens: 80,
    },
    context: { used: 42_000, size: 200_000 },
    cost: { amount: 0.012, currency: 'USD' },
    modelUsage: {
      'model-a': {
        inputTokens: 1200,
        outputTokens: 340,
        cacheCreation: 100,
        cacheRead: 500,
        reasoningOutputTokens: 80,
        totalTokens: 1540,
        modelCalls: 2,
        costUsd: 0.012,
        providerReportedCostUsd: 0.012,
      },
    },
    ...overrides,
  };
}

test('sameTurnUsage compares flat, nested, and modelUsage fields structurally without JSON serialization', () => {
  const usage = baseUsage();
  assert.equal(sameTurnUsage(undefined, undefined), true);
  assert.equal(sameTurnUsage(usage, usage), true);
  assert.equal(sameTurnUsage(usage, undefined), false);
  assert.equal(sameTurnUsage(undefined, usage), false);
  assert.equal(sameTurnUsage(usage, baseUsage()), true);

  assert.equal(sameTurnUsage(usage, baseUsage({ outputTokens: 341 })), false);
  assert.equal(sameTurnUsage(usage, baseUsage({ local: true })), false);
  assert.equal(
    sameTurnUsage(usage, baseUsage({ context: { used: 42_001, size: 200_000 } })),
    false,
  );
  assert.equal(
    sameTurnUsage(usage, baseUsage({ cost: { amount: 0.012, currency: 'EUR' } })),
    false,
  );
  assert.equal(
    sameTurnUsage(usage, baseUsage({ tokens: { ...usage.tokens!, thoughtTokens: 81 } })),
    false,
  );
  assert.equal(
    sameTurnUsage(
      usage,
      baseUsage({
        modelUsage: {
          'model-a': { ...usage.modelUsage!['model-a']!, modelCalls: 3 },
        },
      }),
    ),
    false,
  );
  assert.equal(
    sameTurnUsage(
      usage,
      baseUsage({
        modelUsage: {
          'model-a': usage.modelUsage!['model-a']!,
          'model-b': usage.modelUsage!['model-a']!,
        },
      }),
    ),
    false,
  );
});

test('nativeTimeline preserves entry object identity across streaming deltas and coalesces tool/plan updates', () => {
  const mk = (
    sequence: number,
    type: NativeSessionEvent['type'],
    extra: Partial<NativeSessionEvent> = {},
  ): NativeSessionEvent => ({
    sessionId: 'sess-1',
    generation: 'gen-1',
    commandId: 'cmd-1',
    sequence,
    type,
    at: '2026-12-01T00:00:00.000Z',
    ...extra,
  });

  const initial: NativeSessionEvent[] = [
    mk(1, 'command.submitted', { text: 'Fix it' }),
    mk(2, 'tool.started', {
      nativeId: 't-1',
      tool: { name: 'shell', kind: 'command', command: 'echo hi', status: 'in_progress' },
    }),
    mk(3, 'tool.output.delta', { nativeId: 't-1', chunk: 'hi\n' }),
    mk(4, 'tool.completed', {
      nativeId: 't-1',
      tool: { name: 'shell', kind: 'command', command: 'echo hi', status: 'completed' },
    }),
    mk(5, 'plan.updated', {
      plan: { kind: 'checklist', text: 'Plan', steps: [{ text: 'Step 1', status: 'in-progress' }] },
    }),
    mk(6, 'plan.updated', {
      plan: { kind: 'checklist', text: 'Plan', steps: [{ text: 'Step 1', status: 'completed' }] },
    }),
    mk(7, 'text.delta', { text: 'Hello' }),
    mk(8, 'turn.usage', { usage: { inputTokens: 100, outputTokens: 10 } }),
  ];

  const first = nativeTimeline(initial);
  const nextEvents = [...initial, mk(9, 'text.delta', { text: ' world' })];
  const second = nativeTimeline(nextEvents, first);

  assert.equal(first.length, second.length);
  // User, tool, and plan entries stayed identical objects while only the streaming assistant entry changed.
  assert.equal(second[0], first[0]);
  assert.equal(second[1], first[1]);
  assert.equal(second[2], first[2]);
  assert.notEqual(second[3], first[3]);
  assert.equal(second[3]!.text, 'Hello world');
  assert.equal(second[2]!.text, '1 of 1 step');
});

test('sameNativeHistoryIdentity compares session identity fields directly', () => {
  const page = (
    overrides: Partial<NativeSessionReadResult['session']> = {},
  ): NativeSessionReadResult => ({
    session: {
      id: 'sess-1',
      generation: 'gen-1',
      hostPid: 1,
      processStopped: false,
      runner: 'codex',
      nativeSessionId: 'native-1',
      ownerPrincipalId: 'owner-1',
      executionNodeId: 'local',
      accountContextId: 'ctx-1',
      profileId: 'default',
      cwd: '/repo',
      executable: '/bin/runner',
      version: '1.0.0',
      mode: 'default',
      accountMode: 'native',
      state: 'idle',
      capabilities: {
        modes: ['default'],
        streaming: true,
        tools: true,
        approvals: true,
        questions: true,
        interrupt: true,
        resume: true,
      },
      ...overrides,
    },
    events: [],
    cursor: 0,
    hasMore: false,
  });

  assert.equal(sameNativeHistoryIdentity(page(), page()), true);
  assert.equal(sameNativeHistoryIdentity(page(), page({ generation: 'gen-2' })), false);
  assert.equal(sameNativeHistoryIdentity(page(), page({ workerLeaseId: 'lease-2' })), false);
  assert.equal(
    sameNativeHistoryIdentity(
      { ...page(), scope: { startAfter: 0, endAt: 5, leaseId: 'lease-a' } },
      { ...page(), scope: { startAfter: 0, endAt: 5, leaseId: 'lease-b' } },
    ),
    false,
  );
});
