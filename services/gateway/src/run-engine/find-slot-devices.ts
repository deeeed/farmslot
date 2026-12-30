// find-slot-devices.ts: FIND_SLOT's check that a slot's declared simulator or AVD exists, before
// the slot is claimed. prepare makes the same check, minutes later and with the slot taken.
import type { Run, SlotStatus } from '@farmslot/protocol';

import { isBlindReviewRun } from '../evals/trial-policy.js';
import { missingSlotDevices, type SlotDeviceMissingError } from '../prepare/prepare-device.js';

/** A blind review only reads code, so its own prepare boots no device (`preparesBlindReview`). */
function preparesNoDevice(run: Run): boolean {
  return isBlindReviewRun(run) && !run.prepareProfile;
}

/**
 * The slots selection must skip. Throws when the run can use nothing else: its own slot, or every
 * enabled candidate, declares a device its host does not have.
 */
export async function findMissingDevices(
  run: Run,
  candidates: readonly SlotStatus[],
  inputs: Record<string, unknown>,
): Promise<ReadonlyMap<string, SlotDeviceMissingError>> {
  if (preparesNoDevice(run)) return new Map();
  const enabled = candidates.filter(
    (slot) =>
      (!run.slotId || slot.slot === run.slotId) &&
      slot.enabled &&
      slot.lifecycle !== 'disabled' &&
      !slot.missingFromPool,
  );
  const missing = await missingSlotDevices(enabled);
  if (missing.size === 0) return missing;
  const pinned = run.slotId && missing.get(run.slotId);
  if (pinned) throw pinned;
  const reasons = [...missing.values()].map(({ message }) => message);
  if (missing.size === enabled.length)
    throw new Error(`No ${run.project} slot has its declared device: ${reasons.join('. ')}`);
  inputs.missingDevices = Object.fromEntries(
    [...missing].map(([id, { message }]) => [id, message]),
  );
  return missing;
}

/** The claim's own check, for the paths that bind a slot without scoring it. */
export async function assertSlotDevice(run: Run, slotId: string): Promise<void> {
  if (preparesNoDevice(run)) return;
  const missing = (await missingSlotDevices([{ slot: slotId }])).get(slotId);
  if (missing) throw missing;
}
