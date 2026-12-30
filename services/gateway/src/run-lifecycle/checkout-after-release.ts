// Returning a checkout to idle once its finished run gave the slot up.
import type { Run } from '@farmslot/protocol';

import { updateSlotStatusIf } from '../core/index.js';
import type { EventEmitter } from '../methods/slot/shared.js';

import { reuseSafeIdleSlot } from './safe-idle-slot.js';
import { clearCheckoutRetainedNote, recordSlotTeardownSkipped } from './slot-teardown.js';

/**
 * Return the checkout `run` just released, and note on the run why when it stays. A cancelled
 * run's cleanup retry gives its hold up first, as recovery refuses a checkout a cancelled run
 * owns; when the return then fails, it takes the hold back so the next pass tries again. A
 * recovery that started keeps its own hold, and a new claim keeps the slot. Resolves the reason
 * of a hold taken back, else null.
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
  if (run.status !== 'cancelled' || before?.cleanup_run_id !== run.id) return null;
  const reason = `Cancelled run checkout return failed: ${result.reason}`;
  const held = await updateSlotStatusIf(
    slotId,
    (row) =>
      row.lifecycle === 'ready' &&
      row.slot_epoch === before.slot_epoch &&
      !row.current_run_id &&
      !row.cleanup_run_id &&
      !row.handoff_run_id &&
      !row.workspace_recovery,
    { lifecycle: 'held', phase: 'occupied', cleanup_run_id: run.id, held_reason: reason },
  );
  return held ? reason : null;
}
