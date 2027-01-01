import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { Run } from '@farmslot/protocol';

import { makeRun } from '../run-engine/test-fixtures.js';

import type { SafeIdleSlotResult } from './safe-idle-slot.js';
import { cleanupFailureBlocker } from './slot-release-policy.js';

const SLOT_ID = 'biggy-mme-1';
const RUN_ID = 'bfc23495-67f6-480f-b0d0-364fc2a65dbd';

let slotRow: Record<string, unknown> = {};
let idleResult: SafeIdleSlotResult = { kind: 'unavailable', reason: 'Node is offline' };
const skippedNotes: Array<string | null> = [];
let clearedNotes = 0;

const core = await import('../core/index.js');
mock.module('../core/index.js', {
  namedExports: {
    ...core,
    readSlotRow: async (slotId: string) => (slotId === SLOT_ID ? slotRow : null),
    updateSlotStatusIf: async (
      slotId: string,
      predicate: (row: Record<string, unknown>) => boolean,
      patch: Record<string, unknown>,
    ) => {
      if (slotId !== SLOT_ID || !predicate(slotRow)) return false;
      slotRow = { ...slotRow, ...patch };
      return true;
    },
  },
});

const safeIdle = await import('./safe-idle-slot.js');
mock.module('./safe-idle-slot.js', {
  namedExports: {
    ...safeIdle,
    reuseSafeIdleSlot: async () => idleResult,
  },
});

const teardown = await import('./slot-teardown.js');
mock.module('./slot-teardown.js', {
  namedExports: {
    ...teardown,
    recordSlotTeardownSkipped: async (_run: Run, reason: string | null) => {
      skippedNotes.push(reason);
    },
    clearCheckoutRetainedNote: async () => {
      clearedNotes += 1;
    },
  },
});

const { holdFailedCheckoutReturn, returnCheckoutAfterRelease } =
  await import('./checkout-after-release.js');

beforeEach(() => {
  slotRow = {
    slot: SLOT_ID,
    slot_epoch: 5,
    lifecycle: 'ready',
    phase: null,
    current_run_id: null,
    cleanup_run_id: null,
    handoff_run_id: null,
    workspace_recovery: null,
  };
  idleResult = { kind: 'unavailable', reason: 'Node is offline' };
  skippedNotes.length = 0;
  clearedNotes = 0;
});

test('cleanupFailureBlocker always fails closed for finished and pre-worker idle return failures', () => {
  assert.equal(
    cleanupFailureBlocker(false, false, 'Node is offline'),
    'Finished run checkout return failed: Node is offline',
  );
  assert.equal(
    cleanupFailureBlocker(false, true, 'fetch failed'),
    'Finished run checkout return failed: fetch failed',
  );
  assert.equal(
    cleanupFailureBlocker(true, false, 'dirty'),
    'Pre-worker checkout return failed: dirty',
  );
});

test('returnCheckoutAfterRelease holds a done run slot instead of leaving it ready when reset fails', async () => {
  const run = makeRun({ id: RUN_ID, slotId: SLOT_ID, status: 'done' });
  const held = await returnCheckoutAfterRelease(
    run,
    { slot_epoch: 5, current_run_id: RUN_ID, cleanup_run_id: null },
    () => {},
    false,
  );
  assert.equal(held, 'Finished run checkout return failed: Node is offline');
  assert.equal(slotRow.lifecycle, 'held');
  assert.equal(slotRow.phase, 'occupied');
  assert.equal(slotRow.cleanup_run_id, RUN_ID);
  assert.equal(slotRow.held_reason, 'Finished run checkout return failed: Node is offline');
  assert.deepEqual(skippedNotes, ['Checkout retained: Node is offline']);
});

test('returnCheckoutAfterRelease holds a first-attempt cancelled run slot when checkout reset fails', async () => {
  const run = makeRun({ id: RUN_ID, slotId: SLOT_ID, status: 'cancelled' });
  idleResult = { kind: 'unavailable', reason: 'dirty working tree' };
  const held = await returnCheckoutAfterRelease(
    run,
    { slot_epoch: 5, current_run_id: RUN_ID, cleanup_run_id: null },
    () => {},
    true,
  );
  assert.equal(held, 'Cancelled run checkout return failed: dirty working tree');
  assert.equal(slotRow.lifecycle, 'held');
  assert.equal(slotRow.phase, 'occupied');
  assert.equal(slotRow.cleanup_run_id, RUN_ID);
  assert.equal(slotRow.held_reason, 'Cancelled run checkout return failed: dirty working tree');
});

test('returnCheckoutAfterRelease clears retained note and keeps ready when reset verifies clean base', async () => {
  const run = makeRun({ id: RUN_ID, slotId: SLOT_ID, status: 'done' });
  idleResult = { kind: 'ready' };
  const held = await returnCheckoutAfterRelease(
    run,
    { slot_epoch: 5, current_run_id: RUN_ID, cleanup_run_id: null },
    () => {},
    false,
  );
  assert.equal(held, null);
  assert.equal(slotRow.lifecycle, 'ready');
  assert.equal(clearedNotes, 1);
  assert.deepEqual(skippedNotes, []);
});

test('returnCheckoutAfterRelease does not clobber a slot already claimed by a newer epoch', async () => {
  const run = makeRun({ id: RUN_ID, slotId: SLOT_ID, status: 'done' });
  slotRow = { ...slotRow, slot_epoch: 6, lifecycle: 'busy', current_run_id: 'next-run' };
  const held = await returnCheckoutAfterRelease(
    run,
    { slot_epoch: 5, current_run_id: RUN_ID, cleanup_run_id: null },
    () => {},
    false,
  );
  assert.equal(held, null);
  assert.equal(slotRow.lifecycle, 'busy');
  assert.equal(slotRow.current_run_id, 'next-run');
});

test('holdFailedCheckoutReturn refuses absent epoch and reports hold when recovery already owns it', async () => {
  const run = makeRun({ id: RUN_ID, slotId: SLOT_ID, status: 'done' });
  assert.equal(await holdFailedCheckoutReturn(SLOT_ID, run, null, 'Node is offline'), null);
  assert.equal(slotRow.lifecycle, 'ready', 'missing epoch must not clobber slot');

  slotRow = {
    ...slotRow,
    lifecycle: 'held',
    phase: 'occupied',
    workspace_recovery: { id: 'rec-1', phase: 'reset', completed: ['inspect'] },
  };
  const held = await returnCheckoutAfterRelease(
    run,
    { slot_epoch: 5, current_run_id: RUN_ID, cleanup_run_id: null },
    () => {},
    false,
  );
  assert.equal(
    held,
    'Finished run checkout return failed: Node is offline',
    'recovery hold must still report non-null hold reason instead of success',
  );
});
