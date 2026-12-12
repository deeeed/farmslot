import type { ExecResult } from '@farmslot/protocol';

import type { SlotProbeBatch } from '../methods/slot-probe-batch.js';

/**
 * Why each slot's probe batches last did not run. A refresh logs a reason once, not on every
 * refresh while it lasts. A slot's two batches fail and recover separately: one that runs does not
 * clear the other's reason, and a reason both share is logged once.
 */
const lastReasons = new Map<string, Map<SlotProbeBatch, string>>();

/** One batch's stdout, or undefined when it could not run: its probes then read as unavailable. */
export async function runLoggedProbeBatch(
  slotId: string,
  batch: SlotProbeBatch,
  run: () => Promise<ExecResult>,
): Promise<string | undefined> {
  const reasons = lastReasons.get(slotId) ?? new Map<SlotProbeBatch, string>();
  lastReasons.set(slotId, reasons);
  try {
    const { stdout, exitCode } = await run();
    // A batch that timed out, or still waits for its support bundle, has not recovered.
    if (exitCode === 0) reasons.delete(batch);
    return stdout;
  } catch (error) {
    // Transport failure is not evidence about any probe: each reads as unavailable, as when
    // its own exec failed before probes were batched.
    const reason = error instanceof Error ? error.message : String(error);
    const known = [...reasons.values()].includes(reason);
    reasons.set(batch, reason);
    if (!known) console.warn(`[fleet.refresh] ${slotId}: slot probes did not run`, reason);
    return undefined;
  }
}
