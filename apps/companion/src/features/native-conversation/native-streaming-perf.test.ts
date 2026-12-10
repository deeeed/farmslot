import assert from 'node:assert/strict';
import test from 'node:test';
import { URL } from 'node:url';

import type { NativeSessionEvent, NativeTurnUsage } from '@farmslot/protocol';
import type { NativeTimelineEntry, NativeTimelineRow } from '@farmslot/protocol/client-cache';

import { mountHook } from '../../hooks/hook-harness.fixtures';

import {
  buildTranscriptSignatures,
  resolveStreamingAssistantKey,
  turnUsageSignature,
} from './native-conversation-transcript-state';
import {
  classifyAssistantEntryChange,
  hasContextFillEventInSlice,
  isStrictEventAppend,
  resolveActiveAssistantTextTurnKey,
  resolveIncrementalLivenessSummary,
  tailAffectsSessionAnalytics,
} from './screen-meta-gating';

function mkEvent(
  sequence: number,
  type: NativeSessionEvent['type'],
  extra: Partial<NativeSessionEvent> = {},
): NativeSessionEvent {
  return {
    sessionId: 'sess-1',
    generation: 'gen-1',
    commandId: 'cmd-1',
    sequence,
    type,
    at: '2026-12-01T00:00:00.000Z',
    ...extra,
  };
}

function mkEntry(key: number, kind: NativeTimelineEntry['kind'], text = ''): NativeTimelineEntry {
  return {
    key,
    kind,
    text,
    event: mkEvent(key, kind === 'assistant' ? 'text.delta' : 'turn.completed', { text }),
  };
}

test('turnUsageSignature is deterministic and sensitive to flat, nested, and modelUsage changes', () => {
  const a: NativeTurnUsage = {
    inputTokens: 100,
    outputTokens: 50,
    costUsd: 0.005,
    tokensPerSecond: 40,
    local: false,
    tokens: { inputTokens: 100, outputTokens: 50, totalTokens: 150, cachedReadTokens: 20 },
    context: { used: 10_000, size: 200_000 },
    cost: { amount: 0.005, currency: 'USD' },
    modelUsage: {
      'model-b': { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      'model-a': { inputTokens: 90, outputTokens: 45, totalTokens: 135 },
    },
  };
  const reordered: NativeTurnUsage = {
    ...a,
    modelUsage: {
      'model-a': { inputTokens: 90, outputTokens: 45, totalTokens: 135 },
      'model-b': { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    },
  };
  assert.equal(turnUsageSignature(a), turnUsageSignature(reordered));
  assert.notEqual(turnUsageSignature(a), turnUsageSignature({ ...a, outputTokens: 51 }));
  assert.notEqual(
    turnUsageSignature(a),
    turnUsageSignature({ ...a, context: { used: 10_001, size: 200_000 } }),
  );

  const sigs = buildTranscriptSignatures({
    workFoldLabels: new Map(),
    streamingThinkingKeys: new Set(),
    liveToolKeys: new Set(),
    turnUsageByEntryKey: new Map([[5, a]]),
    supersededCardKeys: new Set(),
  });
  assert.equal(sigs.turnUsageSignature, `5:${turnUsageSignature(a)}`);
});

test('resolveStreamingAssistantKey identifies only the active assistant entry of a running turn', () => {
  const userRow: NativeTimelineRow = { kind: 'entry', key: 1, entry: mkEntry(1, 'user', 'Hi') };
  const assistantRow: NativeTimelineRow = {
    kind: 'entry',
    key: 2,
    entry: mkEntry(2, 'assistant', 'Streaming'),
  };
  const completedRow: NativeTimelineRow = {
    kind: 'entry',
    key: 3,
    entry: { key: 3, kind: 'status', text: 'Done', event: mkEvent(3, 'turn.completed') },
  };

  assert.equal(resolveStreamingAssistantKey([userRow, assistantRow], 'running'), 2);
  assert.equal(resolveStreamingAssistantKey([userRow, assistantRow], 'idle'), undefined);
  assert.equal(
    resolveStreamingAssistantKey([userRow, assistantRow, completedRow], 'running'),
    undefined,
  );
  assert.equal(resolveStreamingAssistantKey([userRow], 'running'), undefined);
});

test('screen-meta-gating skips analytics and context-fill rescans on repeated streaming deltas', () => {
  const e1 = mkEvent(1, 'command.submitted', { text: 'Hello' });
  const e2 = mkEvent(2, 'text.delta', { text: 'First ' });
  const e3 = mkEvent(3, 'text.delta', { text: 'chunk' });
  const e4 = mkEvent(4, 'thinking.delta', { text: 'hmm' });
  const e5 = mkEvent(5, 'tool.output.delta', { chunk: 'out' });
  const e6 = mkEvent(6, 'turn.usage', { usage: { context: { used: 5000, size: 100_000 } } });

  const base = [e1, e2];
  const afterDelta = [e1, e2, e3, e4, e5];
  assert.equal(isStrictEventAppend(base, afterDelta), true);
  assert.equal(isStrictEventAppend(base, [e2, e3]), false);

  const activeKey = resolveActiveAssistantTextTurnKey(base);
  assert.ok(activeKey);
  assert.equal(tailAffectsSessionAnalytics(afterDelta, base.length, activeKey), false);
  assert.equal(hasContextFillEventInSlice(afterDelta, base.length), false);

  // First text.delta of a turn without an active key DOES trigger analytics.
  assert.equal(tailAffectsSessionAnalytics([e1, e2], 1, null), true);

  // turn.usage triggers both analytics and context fill immediately.
  const withUsage = [...afterDelta, e6];
  assert.equal(tailAffectsSessionAnalytics(withUsage, afterDelta.length, activeKey), true);
  assert.equal(hasContextFillEventInSlice(withUsage, afterDelta.length), true);
});

test('resolveIncrementalLivenessSummary retains reference within the same second and updates across boundaries', () => {
  const toolStart = mkEvent(1, 'tool.started', {
    nativeId: 't-1',
    at: '2026-12-01T00:00:10.100Z',
    tool: { name: 'bash', kind: 'command', status: 'in_progress' },
  });
  const firstEvents = [toolStart];
  const initial = resolveIncrementalLivenessSummary({
    prev: null,
    prevEvents: [],
    nextEvents: firstEvents,
    lastEventAt: undefined,
  });
  assert.ok(initial);
  assert.equal(initial.hasActiveTool, true);
  assert.equal(initial.activeToolName, 'bash');

  // Same-second tool.output.delta with same summary? Event type changes from tool.started -> tool.output.delta.
  const delta1 = mkEvent(2, 'tool.output.delta', {
    nativeId: 't-1',
    at: '2026-12-01T00:00:10.200Z',
    chunk: 'a',
  });
  const secondEvents = [toolStart, delta1];
  const afterDelta1 = resolveIncrementalLivenessSummary({
    prev: initial,
    prevEvents: firstEvents,
    nextEvents: secondEvents,
    lastEventAt: undefined,
  });
  assert.ok(afterDelta1);
  assert.equal(afterDelta1.hasActiveTool, true);
  assert.equal(afterDelta1.activeToolName, 'bash');

  // Another tool.output.delta in the same 1s bucket keeps the exact previous reference.
  const delta2 = mkEvent(3, 'tool.output.delta', {
    nativeId: 't-1',
    at: '2026-12-01T00:00:10.800Z',
    chunk: 'b',
  });
  const thirdEvents = [toolStart, delta1, delta2];
  const afterDelta2 = resolveIncrementalLivenessSummary({
    prev: afterDelta1,
    prevEvents: secondEvents,
    nextEvents: thirdEvents,
    lastEventAt: undefined,
  });
  assert.equal(afterDelta2, afterDelta1);

  // tool.completed clears active tool immediately via full recompute.
  const toolDone = mkEvent(4, 'tool.completed', {
    nativeId: 't-1',
    at: '2026-12-01T00:00:11.000Z',
    tool: { name: 'bash', kind: 'command', status: 'completed' },
  });
  const afterDone = resolveIncrementalLivenessSummary({
    prev: afterDelta2,
    prevEvents: thirdEvents,
    nextEvents: [...thirdEvents, toolDone],
    lastEventAt: undefined,
  });
  assert.ok(afterDone);
  assert.equal(afterDone.hasActiveTool, false);
});

test('classifyAssistantEntryChange distinguishes none, in-place assistant deltas, and structural edits', () => {
  const u = mkEntry(1, 'user', 'Hi');
  const a1 = mkEntry(2, 'assistant', 'Hel');
  const a2 = mkEntry(2, 'assistant', 'Hello');
  const t1 = mkEntry(3, 'thinking', 'a');
  const t2 = mkEntry(3, 'thinking', 'ab');

  assert.equal(classifyAssistantEntryChange([u, a1], [u, a1]), 'none');
  assert.equal(classifyAssistantEntryChange([u, a1, t1], [u, a1, t2]), 'none');
  assert.equal(classifyAssistantEntryChange([u, a1], [u, a2]), 'in-place-assistant');
  assert.equal(classifyAssistantEntryChange([u], [u, a1]), 'structural');
});

test('useThrottledStreamingText throttles rapid streaming updates and flushes immediately on settle or recycle', () => {
  let nowMs = 1000;
  let nextTimerId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const hook = mountHook<[string, boolean, string | number, number?]>(
    new URL('./use-throttled-streaming-text.ts', import.meta.url),
    'useThrottledStreamingText',
    {},
    {
      Date: { now: () => nowMs },
      setTimeout: (fn: () => void, ms: number) => {
        const id = nextTimerId++;
        timers.set(id, { at: nowMs + ms, fn });
        return id;
      },
      clearTimeout: (id: number) => {
        timers.delete(id);
      },
    },
  );

  try {
    // Leading edge commits immediately on initial streaming render.
    assert.equal(hook.render('Hello', true, 10, 200), 'Hello');
    assert.equal(timers.size, 0);

    // 60ms later: held at 'Hello' and schedules one trailing timer.
    nowMs = 1060;
    assert.equal(hook.render('Hello wor', true, 10, 200), 'Hello');
    assert.equal(timers.size, 1);

    // 120ms later: still held, still only 1 timer.
    nowMs = 1120;
    assert.equal(hook.render('Hello world!', true, 10, 200), 'Hello');
    assert.equal(timers.size, 1);

    // Trailing timer fires at 200ms and commits the latest buffered text.
    nowMs = 1200;
    const [pending] = [...timers.values()];
    timers.clear();
    pending!.fn();
    assert.equal(hook.render('Hello world!', true, 10, 200), 'Hello world!');

    // Another delta within 60ms is held, then settling (`streaming=false`) flushes immediately.
    nowMs = 1260;
    assert.equal(hook.render('Hello world! Final', true, 10, 200), 'Hello world!');
    assert.equal(timers.size, 1);
    assert.equal(hook.render('Hello world! Final', false, 10, 200), 'Hello world! Final');
    assert.equal(timers.size, 0);

    // Cell recycle (`resetKey` changes) displays the new entry's text synchronously.
    assert.equal(hook.render('Next entry', true, 25, 200), 'Next entry');
  } finally {
    hook.cleanup();
  }
});
