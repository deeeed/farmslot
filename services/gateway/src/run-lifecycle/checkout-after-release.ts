// Returning a checkout to idle once its finished run gave the slot up.
import type { Run } from '@farmslot/protocol';

import { readSlotRow, updateSlotStatusIf } from '../core/index.js';
import type { EventEmitter } from '../methods/slot/shared.js';

import { reuseSafeIdleSlot } from './safe-idle-slot.js';
import { clearCheckoutRetainedNote, recordSlotTeardownSkipped } from './slot-teardown.js';

/**
 * Fail closed when a checkout return fails after ownership was dropped: put the slot into a
 * retryable occupied hold instead of leaving an unverified/dirty checkout marked `ready`.
 * Requires a known numeric epoch so a missing snapshot can never clobber a newer claim.
 * If recovery or this run's cleanup already kept a hold on the slot, returns the hold reason
 * so callers do not report the slot as released.
 */
export async function holdFailedCheckoutReturn(
  slotId: string,
  run: Pick<Run, 'id' | 'status'>,
  before: Readonly<Record<string, unknown>> | null,
  detail: string,
): Promise<string | null> {
  const prefix = run.status === 'cancelled' ? 'Cancelled run' : 'Finished run';
  const reason = `${prefix} checkout return failed: ${detail}`;
  const expectedEpoch = before?.slot_epoch;
  if (typeof expectedEpoch !== 'number') {
    const row = await readSlotRow(slotId);
    if (row?.workspace_recovery || (row?.lifecycle === 'held' && row.cleanup_run_id === run.id))
      return reason;
    return null;
  }
  const held = await updateSlotStatusIf(
    slotId,
    (row) =>
      row.lifecycle === 'ready' &&
      row.slot_epoch === expectedEpoch &&
      !row.current_run_id &&
      !row.cleanup_run_id &&
      !row.handoff_run_id &&
      !row.workspace_recovery,
    { lifecycle: 'held', phase: 'occupied', cleanup_run_id: run.id, held_reason: reason },
  );
  if (held) return reason;
  const current = await readSlotRow(slotId);
  if (
    current &&
    current.slot_epoch === expectedEpoch &&
    (current.workspace_recovery ||
      (current.lifecycle === 'held' && current.cleanup_run_id === run.id))
  ) {
    return reason;
  }
  return null;
}

/**
 * Return the checkout `run` just released, and note on the run why when it stays. When the
 * return fails, take the occupied cleanup hold back so an unverified or dirty checkout is never
 * left marked `ready`, and the next reconcile pass retries it. A recovery that started keeps its
 * own hold, and a new claim keeps the slot. Resolves the reason of a hold taken back, else null.
 */
export async function returnCheckoutAfterRelease(
  run: Run,
  before: Readonly<Record<string, unknown>> | null,
  emit: EventEmitter,
  retainedCandidate: boolean,
): Promise<string | null> {
  const slotId = run.slotId!;
  const result = await reuseSafeIdleSlot(slotId, emit, {
    epoch: Number(before?.slot_epoch) || 0,
    runId: null,
    recordRunId: run.id,
    retainedCandidate,
  });
  if (result.kind === 'ready') {
    // The first attempt's note is stale once the checkout is back at idle.
    await clearCheckoutRetainedNote(run);
    return null;
  }
  await recordSlotTeardownSkipped(run, `Checkout retained: ${result.reason}`);
  return holdFailedCheckoutReturn(slotId, run, before, result.reason);
}
