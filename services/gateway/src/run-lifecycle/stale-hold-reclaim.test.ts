import assert from 'node:assert/strict';
import test from 'node:test';

import { cancelledRunHoldReason, type RunStatus, type RunStep } from '@farmslot/protocol';

import { SLOT_CLEANUP_STOP_UNCONFIRMED } from '../core/index.js';

import { processInSlotRepoReason } from './cleanup-hold.js';
import {
  CANCELLED_REPLAY_HOLD_RECLAIM_MS,
  type StaleHoldRun,
  staleTerminalHold,
} from './stale-hold-reclaim.js';

const NOW = Date.parse('2026-11-29T12:00:00Z');
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

function held(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    lifecycle: 'held',
    phase: 'occupied',
    current_run_id: 'run-1',
    held_reason: 'Workspace cleanup deferred',
    ...fields,
  };
}

function run(status: RunStatus, fields: Partial<StaleHoldRun> = {}): StaleHoldRun {
  return {
    id: 'run-1',
    slotId: 'slot-1',
    status,
    updatedAt: minutesAgo(120),
    statusChangedAt: minutesAgo(120),
    steps: [],
    ...fields,
  };
}

test('a hold whose run finished or no longer exists is stale', () => {
  for (const status of ['done', 'failed'] as const)
    assert.deepEqual(staleTerminalHold('slot-1', held(), run(status), NOW), {
      slotId: 'slot-1',
      runId: 'run-1',
      runStatus: status,
      heldReason: 'Workspace cleanup deferred',
    });
  assert.equal(staleTerminalHold('slot-1', held(), undefined, NOW)?.runStatus, 'missing');
  // A cleanup hold names its run in cleanup_run_id once ownership was released.
  assert.equal(
    staleTerminalHold(
      'slot-1',
      held({ current_run_id: null, cleanup_run_id: 'run-1' }),
      run('cancelled', { statusChangedAt: minutesAgo(1) }),
      NOW,
    )?.runStatus,
    'cancelled',
  );
});

test("a cancelled run's replay hold is kept until the grace period ends", () => {
  const replay = held({ held_reason: cancelledRunHoldReason('run-1') });
  const grace = CANCELLED_REPLAY_HOLD_RECLAIM_MS / 60_000;
  const at = (minutes: number) =>
    staleTerminalHold(
      'slot-1',
      replay,
      run('cancelled', { statusChangedAt: minutesAgo(minutes) }),
      NOW,
    );
  assert.equal(at(1), null);
  assert.equal(at(grace - 1), null);
  assert.equal(at(grace + 1)?.runStatus, 'cancelled');
  // Older records without statusChangedAt fall back to updatedAt.
  assert.equal(
    staleTerminalHold(
      'slot-1',
      replay,
      run('cancelled', { statusChangedAt: undefined, updatedAt: minutesAgo(1) }),
      NOW,
    ),
    null,
  );
});

test('live runs, gates and operator holds are never stale', () => {
  for (const status of ['human-gating', 'monitoring', 'ci-watching', 'needs-decision'] as const)
    assert.equal(staleTerminalHold('slot-1', held(), run(status), NOW), null, status);
  // A refused completion prerequisite keeps its slot for the gate's replay.
  const refusal: RunStep = {
    name: 'complete',
    status: 'failed',
    outputs: { gatePrerequisiteRefusal: { reason: 'recipe proof missing' } },
  };
  assert.equal(staleTerminalHold('slot-1', held(), run('failed', { steps: [refusal] }), NOW), null);
  assert.equal(
    staleTerminalHold(
      'slot-1',
      held({ held_reason: processInSlotRepoReason('4242') }),
      undefined,
      NOW,
    ),
    null,
    "a gone run's process still uses the checkout",
  );
  assert.equal(
    staleTerminalHold('slot-1', held({ current_run_id: null }), undefined, NOW),
    null,
    'a hold that names no run is an operator hold',
  );
  for (const fields of [
    { handoff_run_id: 'run-2' },
    { workspace_recovery: { id: 'recovery-1' } },
    { [SLOT_CLEANUP_STOP_UNCONFIRMED]: true },
    { phase: 'ci-watch' },
    { lifecycle: 'busy' },
  ])
    assert.equal(
      staleTerminalHold('slot-1', held(fields), run('done'), NOW),
      null,
      JSON.stringify(fields),
    );
  assert.equal(
    staleTerminalHold('slot-1', held(), run('done', { slotId: 'slot-2' }), NOW),
    null,
    'a run that moved to another slot is not this hold to reclaim',
  );
});
