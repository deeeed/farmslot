import assert from 'node:assert/strict';
import test from 'node:test';

import { cancelledRunHoldReason, type RunStatus, type RunStep } from '@farmslot/protocol';

import { SLOT_CLEANUP_STOP_UNCONFIRMED } from '../core/index.js';

import { type StaleHoldRun, staleTerminalHold } from './stale-hold-reclaim.js';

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
    steps: [],
    ...fields,
  };
}

test('a hold whose run finished or no longer exists is stale', () => {
  for (const status of ['done', 'failed'] as const)
    assert.deepEqual(staleTerminalHold('slot-1', held(), run(status)), {
      slotId: 'slot-1',
      runId: 'run-1',
      runStatus: status,
      heldReason: 'Workspace cleanup deferred',
    });
  assert.equal(staleTerminalHold('slot-1', held(), undefined)?.runStatus, 'missing');
  // A cleanup hold names its run in cleanup_run_id once ownership was released.
  assert.equal(
    staleTerminalHold(
      'slot-1',
      held({ current_run_id: null, cleanup_run_id: 'run-1' }),
      run('cancelled'),
    )?.runStatus,
    'cancelled',
  );
});

test("a cancelled run's replay hold is never stale: only a dispatch or release takes it", () => {
  const replay = held({ held_reason: cancelledRunHoldReason('run-1') });
  assert.equal(staleTerminalHold('slot-1', replay, run('cancelled')), null);
});

test('live runs, gates and operator holds are never stale', () => {
  for (const status of [
    'human-gating',
    'monitoring',
    'ci-watching',
    'blocked',
    'paused',
    'needs-decision',
  ] as const)
    assert.equal(staleTerminalHold('slot-1', held(), run(status)), null, status);
  // A refused completion prerequisite keeps its slot for the gate's replay.
  const refusal: RunStep = {
    name: 'complete',
    status: 'failed',
    outputs: { gatePrerequisiteRefusal: { reason: 'recipe proof missing' } },
  };
  assert.equal(staleTerminalHold('slot-1', held(), run('failed', { steps: [refusal] })), null);
  assert.equal(
    staleTerminalHold('slot-1', held({ current_run_id: null }), undefined),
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
      staleTerminalHold('slot-1', held(fields), run('done')),
      null,
      JSON.stringify(fields),
    );
  assert.equal(
    staleTerminalHold('slot-1', held(), run('done', { slotId: 'slot-2' })),
    null,
    'a run that moved to another slot is not this hold to reclaim',
  );
});
