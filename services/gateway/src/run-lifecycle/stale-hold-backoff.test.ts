import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { Run } from '@farmslot/protocol';

let slotRow: Record<string, unknown> | null = null;
let runRecord: Run | undefined;
let retryResult = false;
let retryCalls = 0;

const core = await import('../core/index.js');
mock.module('../core/index.js', {
  namedExports: {
    ...core,
    readSlotRow: async () => (slotRow ? { ...slotRow } : null),
    updateSlotStatusIf: async (
      _slotId: string,
      predicate: (row: Record<string, unknown>) => boolean,
      patch: Record<string, unknown>,
    ) => {
      if (!slotRow || !predicate(slotRow)) return false;
      slotRow = { ...slotRow, ...patch };
      return true;
    },
  },
});

const store = await import('../runs/store.js');
mock.module('../runs/store.js', {
  namedExports: {
    ...store,
    getRunWithArchived: async () => runRecord,
    runRecordAbsent: async () => false,
  },
});

mock.module('./slot-teardown.js', {
  namedExports: {
    retryOccupiedRunSlot: async () => {
      retryCalls++;
      return retryResult;
    },
    reclaimRunlessHold: async () => false,
  },
});

const {
  DEMAND_RECHECK_MIN_MS,
  OCCUPIED_HOLD_BACKOFF_MAX_MS,
  OCCUPIED_HOLD_BACKOFF_MIN_MS,
  reconcileOccupiedHold,
  requestOccupiedHoldRecheck,
  resetOccupiedHoldBackoff,
} = await import('./stale-hold-reclaim.js');
const { processInSlotRepoReason } = await import('./cleanup-hold.js');
const { makeRun } = await import('../run-engine/test-fixtures.js');

const SLOT_ID = 'macpro-audiolab-5';
const RUN_ID = 'fab644f8';

beforeEach(() => {
  resetOccupiedHoldBackoff();
  retryResult = false;
  retryCalls = 0;
  runRecord = makeRun({ id: RUN_ID, slotId: SLOT_ID, status: 'done' });
  slotRow = {
    slot: SLOT_ID,
    lifecycle: 'held',
    phase: 'occupied',
    current_run_id: null,
    cleanup_run_id: RUN_ID,
    held_reason: processInSlotRepoReason('13064'),
  };
});

test('reconcileOccupiedHold backs off 5m -> 10m -> 20m -> 40m -> 60m for an unchanged hold', async () => {
  let clock = 1_000_000;
  const now = () => clock;

  // Attempt 1 runs immediately when first observed.
  assert.equal(await reconcileOccupiedHold(SLOT_ID, now), false);
  assert.equal(retryCalls, 1);

  const expectedIntervals = [
    OCCUPIED_HOLD_BACKOFF_MIN_MS, // 5m
    10 * 60_000,
    20 * 60_000,
    40 * 60_000,
    OCCUPIED_HOLD_BACKOFF_MAX_MS, // 60m
    OCCUPIED_HOLD_BACKOFF_MAX_MS, // stays capped at 60m
  ];

  for (const [index, waitMs] of expectedIntervals.entries()) {
    // 1ms before the backoff expires: skipped with zero retry calls.
    clock += waitMs - 1;
    assert.equal(await reconcileOccupiedHold(SLOT_ID, now), false);
    assert.equal(retryCalls, index + 1, `should stay backed off before ${waitMs}ms`);

    // At the exact expiry: one retry runs.
    clock += 1;
    assert.equal(await reconcileOccupiedHold(SLOT_ID, now), false);
    assert.equal(retryCalls, index + 2, `should retry once at ${waitMs}ms`);
  }
});

test('reconcileOccupiedHold resets backoff immediately when heldReason changes or manual release resets it', async () => {
  let clock = 2_000_000;
  const now = () => clock;

  assert.equal(await reconcileOccupiedHold(SLOT_ID, now), false);
  assert.equal(retryCalls, 1);

  // One minute later with the same heldReason: suppressed by 5m backoff.
  clock += 60_000;
  assert.equal(await reconcileOccupiedHold(SLOT_ID, now), false);
  assert.equal(retryCalls, 1);

  // Changing heldReason resets backoff immediately.
  slotRow = { ...slotRow!, held_reason: processInSlotRepoReason('99999') };
  assert.equal(await reconcileOccupiedHold(SLOT_ID, now), false);
  assert.equal(retryCalls, 2);

  // Suppressed again for the new heldReason...
  clock += 60_000;
  assert.equal(await reconcileOccupiedHold(SLOT_ID, now), false);
  assert.equal(retryCalls, 2);

  // ...until manual release calls resetOccupiedHoldBackoff(SLOT_ID).
  resetOccupiedHoldBackoff(SLOT_ID);
  retryResult = true;
  assert.equal(await reconcileOccupiedHold(SLOT_ID, now), true);
  assert.equal(retryCalls, 3);
});

test('requestOccupiedHoldRecheck bypasses 5m background backoff with a 10s demand throttle', async () => {
  let clock = 3_000_000;
  const now = () => clock;

  // Initial background attempt fails and sets 5m backoff.
  assert.equal(await reconcileOccupiedHold(SLOT_ID, now), false);
  assert.equal(retryCalls, 1);

  // 15s later, background reconcile is still backed off, but a pinned waiter's demand recheck runs.
  clock += 15_000;
  assert.equal(await reconcileOccupiedHold(SLOT_ID, now), false);
  assert.equal(retryCalls, 1);
  assert.equal(await requestOccupiedHoldRecheck(SLOT_ID, now), false);
  assert.equal(retryCalls, 2);

  // Immediate repeat demand recheck within 10s is throttled.
  clock += DEMAND_RECHECK_MIN_MS - 1;
  assert.equal(await requestOccupiedHoldRecheck(SLOT_ID, now), false);
  assert.equal(retryCalls, 2);

  // At 10s, once the PID exits, the demand recheck releases the slot immediately.
  clock += 1;
  retryResult = true;
  assert.equal(await requestOccupiedHoldRecheck(SLOT_ID, now), true);
  assert.equal(retryCalls, 3);
});
