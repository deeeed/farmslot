import assert from 'node:assert/strict';
import test from 'node:test';

import type { SlotStatus } from '@farmslot/protocol';

import { cancelledRunHoldReason } from '../../../../../packages/protocol/src/slots/cancelled-run-slot';

import { offeredSlotRelease, selectCancelledRunHoldSlot } from './run-slot-release';

const run = {
  id: 'run-1',
  status: 'cancelled' as const,
  steps: [{ name: 'monitor', status: 'failed' as const, startedAt: '2026-11-02T00:00:00.000Z' }],
};
const slots = [
  {
    slot: 'slot-1',
    lifecycle: 'held' as const,
    phase: 'occupied' as const,
    currentRunId: 'run-1',
    heldReason: cancelledRunHoldReason('run-1'),
  },
];

function slot(overrides: Partial<SlotStatus> = {}): SlotStatus {
  return {
    slot: 'node-1-slot-1',
    machine: 'node-1',
    platform: 'ios',
    project: 'example-app',
    health: { ssh: 'OK', device: '-', devserver: '-', cdp: '-', fixtures: '-' },
    branch: 'main',
    agent: 'working',
    enabled: true,
    dispatchable: false,
    lifecycle: 'busy',
    phase: 'working',
    warm: false,
    taskId: null,
    taskFile: null,
    currentRunId: 'run-other',
    dispatchedAt: null,
    completedAt: null,
    runner: null,
    model: null,
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
    ...overrides,
  };
}

test('a cancelled run holding its slot is offered the release only while run.get is actionable', () => {
  assert.equal(offeredSlotRelease(run, slots, false), null);
  assert.deepEqual(offeredSlotRelease(run, slots, true)?.hold.releaseParams, {
    slotId: 'slot-1',
    expectedRunId: 'run-1',
    forceReset: true,
  });
});

test('selectCancelledRunHoldSlot returns null for non-cancelled runs or non-held slots', () => {
  const heldSlots = [
    slot({
      slot: 'node-1-slot-1',
      lifecycle: 'held',
      phase: 'occupied',
      currentRunId: 'run-1',
      heldReason: cancelledRunHoldReason('run-1'),
    }),
  ];

  assert.equal(selectCancelledRunHoldSlot(heldSlots, 'run-1', 'node-1-slot-1', false), null);
  assert.equal(selectCancelledRunHoldSlot(undefined, 'run-1', 'node-1-slot-1', true), null);
  assert.equal(
    selectCancelledRunHoldSlot([slot({ currentRunId: 'run-1' })], 'run-1', 'node-1-slot-1', true),
    null,
  );
});

test('selectCancelledRunHoldSlot isolates the 5 hold fields from unrelated slot heartbeats', () => {
  const heldReason = cancelledRunHoldReason('run-1');
  const first = selectCancelledRunHoldSlot(
    [
      slot({ slot: 'node-1-slot-2', currentRunId: 'run-2', taskStepProgress: 0.2 }),
      slot({
        slot: 'node-1-slot-1',
        lifecycle: 'held',
        phase: 'occupied',
        currentRunId: 'run-1',
        heldReason,
        taskStepProgress: 0.1,
        branch: 'fix/a',
      }),
    ],
    'run-1',
    'node-1-slot-1',
    true,
  );
  const afterHeartbeat = selectCancelledRunHoldSlot(
    [
      slot({ slot: 'node-1-slot-2', currentRunId: 'run-2', taskStepProgress: 0.9 }),
      slot({
        slot: 'node-1-slot-1',
        lifecycle: 'held',
        phase: 'occupied',
        currentRunId: 'run-1',
        heldReason,
        taskStepProgress: 0.5,
        branch: 'fix/b',
      }),
    ],
    'run-1',
    'node-1-slot-1',
    true,
  );

  assert.deepEqual(first, {
    slot: 'node-1-slot-1',
    lifecycle: 'held',
    phase: 'occupied',
    currentRunId: 'run-1',
    heldReason,
  });
  assert.deepEqual(afterHeartbeat, first);
});
