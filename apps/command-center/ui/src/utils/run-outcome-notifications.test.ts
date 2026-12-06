import assert from 'node:assert/strict';
import test from 'node:test';

import type { RunStatus } from '@farmslot/protocol';

import { RunOutcomeTracker } from './run-outcome-notifications.js';

function makeRun(id: string, status: RunStatus, slotId = 'slot-1') {
  return {
    id,
    status,
    flowType: 'fix-bug' as const,
    ticketOrPr: `PR-${id}`,
    slotId,
  };
}

test('RunOutcomeTracker stays silent on initial hydration and history pagination', () => {
  const tracker = new RunOutcomeTracker();
  tracker.setOwner('owner-1');

  // Initial snapshot with already-done and already-failed runs must stay quiet.
  assert.deepEqual(
    tracker.observe(
      'owner-1',
      [
        makeRun('old-done', 'done'),
        makeRun('old-fail', 'failed'),
        makeRun('active', 'dispatching'),
      ],
      true,
    ),
    [],
  );

  // History pagination adding older terminal runs must also stay quiet.
  assert.deepEqual(
    tracker.observe(
      'owner-1',
      [
        makeRun('old-done', 'done'),
        makeRun('old-fail', 'failed'),
        makeRun('active', 'dispatching'),
        makeRun('archived-1', 'done'),
      ],
      true,
    ),
    [],
  );
});

test('RunOutcomeTracker emits once on live transition into done or failed and resets on owner switch', () => {
  const tracker = new RunOutcomeTracker();
  tracker.setOwner('owner-1');

  tracker.observe(
    'owner-1',
    [makeRun('run-a', 'dispatching'), makeRun('run-b', 'reviewing', 'slot-2')],
    true,
  );

  const first = tracker.observe(
    'owner-1',
    [makeRun('run-a', 'done'), makeRun('run-b', 'failed', 'slot-2')],
    true,
  );
  assert.equal(first.length, 2);
  assert.equal(first[0]?.category, 'runCompleted');
  assert.equal(first[0]?.route, '#run/run-a');
  assert.equal(first[1]?.category, 'runFailed');
  assert.equal(first[1]?.slotId, 'slot-2');

  // Repeated snapshot or RUN_COMPLETED event for the same outcome does not double-emit.
  assert.deepEqual(
    tracker.observe(
      'owner-1',
      [makeRun('run-a', 'done'), makeRun('run-b', 'failed', 'slot-2')],
      true,
    ),
    [],
  );
  assert.equal(tracker.recordLiveCompletedEvent('owner-1', makeRun('run-a', 'done')), null);

  // Direct live RUN_COMPLETED event for a fast run emits once.
  const liveEvent = tracker.recordLiveCompletedEvent('owner-1', makeRun('fast-run', 'done'));
  assert.equal(liveEvent?.runId, 'fast-run');
  assert.equal(tracker.recordLiveCompletedEvent('owner-1', makeRun('fast-run', 'done')), null);

  // Owner switch resets hydration and dedupe state.
  tracker.setOwner('owner-2');
  assert.deepEqual(tracker.observe('owner-1', [makeRun('run-x', 'done')], true), []);
  assert.deepEqual(tracker.observe('owner-2', [makeRun('run-x', 'done')], true), []);
});

test('RunOutcomeTracker alerts again if a failed run is resumed and finishes a second time', () => {
  const tracker = new RunOutcomeTracker();
  tracker.setOwner('owner-1');

  tracker.observe('owner-1', [makeRun('run-retry', 'dispatching')], true);
  assert.equal(tracker.observe('owner-1', [makeRun('run-retry', 'failed')], true).length, 1);

  // Run resumes back to an active status, then fails again.
  assert.deepEqual(tracker.observe('owner-1', [makeRun('run-retry', 'dispatching')], true), []);
  const second = tracker.observe('owner-1', [makeRun('run-retry', 'failed')], true);
  assert.equal(second.length, 1);
  assert.equal(second[0]?.category, 'runFailed');
});
