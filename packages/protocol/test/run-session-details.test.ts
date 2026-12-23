import assert from 'node:assert/strict';
import test from 'node:test';

import { pendingDispatches } from '../src/client-cache/pending-dispatches.js';
import {
  accumulateNativeSessionAnalytics,
  deriveNativeSessionAnalytics,
  type NativeSessionEvent,
  type QueueItem,
  sessionUsageDetails,
} from '../src/index.js';

const model = 'gemini-pro-orchestrator-neon';
const session = { runner: 'sample', model };
const turn: NativeSessionEvent = {
  sessionId: 'session',
  generation: '1',
  commandId: 'one',
  sequence: 1,
  at: '2026-12-01T12:00:00Z',
  type: 'turn.usage',
  usage: { inputTokens: 1_000_000, outputTokens: 0 },
};

test('orchestrator uses logged model per turn across history pages, not its alias or last model', () => {
  const cumulative = accumulateNativeSessionAnalytics([
    { ...turn, data: { model: 'gemini-4-neon' } },
  ]);
  const flash = { inputTokens: 1_000_000, outputTokens: 0, totalTokens: 1_000_000 };
  const second: NativeSessionEvent = {
    ...turn,
    commandId: 'two',
    sequence: 2,
    data: { model },
    usage: { ...turn.usage, modelUsage: { 'gemini-3-flash': flash } },
  };
  const analytics = deriveNativeSessionAnalytics({
    session,
    cumulative,
    events: [second, { ...second, sequence: 3, type: 'turn.completed' }],
  });
  assert.equal(analytics.costSource, 'estimated');
  assert.equal(analytics.costUsd, 3.5);
  assert.equal(analytics.totalTokens, 2_000_000);
  const fallback = deriveNativeSessionAnalytics({ session, events: [turn] });
  assert.equal(
    sessionUsageDetails({ analytics: fallback, model }).costText,
    '~$3.00 (Neon reference, not billed cost)',
  );
});

test('Up Next excludes cancelled, restored, dispatched and ambiguous placements; priority breaks ties', () => {
  const slot = { slot: 'box-1', project: 'example' };
  const item: QueueItem = {
    id: 'regular',
    project: slot.project,
    slotId: slot.slot,
    ticketOrPr: 'demo',
    flowType: 'fix-bug',
    status: 'queued',
    priority: 10,
    createdAt: turn.at,
  };
  const pending = pendingDispatches(
    [
      item,
      { ...item, id: 'cancelled', status: 'cancelled' },
      { ...item, id: 'any', slotId: undefined },
      { ...item, id: 'restoring', kind: 'restore' },
      { ...item, id: 'done', runId: 'r1' },
      { ...item, id: 'priority', slotId: undefined, allowedSlots: [slot.slot], priority: 1 },
      { ...item, id: 'elsewhere', slotId: 'box-2' },
    ],
    slot,
  );
  assert.deepEqual(
    pending.map((entry) => entry.id),
    ['priority', 'regular'],
  );
});
