// run-engine/find-slot-host-load.ts — FIND_SLOT's host-load and disk-floor gate, run before
// any slot is claimed.
import type { SlotStatus } from '@farmslot/protocol';

import { assertRunDiskRoom } from '../dispatch/disk-floor.js';
import type { SlotLoadWait, SlotSelectionOptions } from '../dispatch/index.js';
import { getRun, persistRunNow, updateRunStep } from '../runs/store.js';

/**
 * Persist the automatic load exclusions before any wait. Returns the wait for a pinned slot
 * whose machine is excluded anyway: a drain does that, and the pin waits before any slot
 * work instead of claiming a slot its node refuses. A node under the dispatch disk floor
 * refuses the run here instead: waiting frees no disk.
 */
export async function recordHostLoadSelection(
  runId: string,
  inputs: Record<string, unknown>,
  slots: readonly SlotStatus[],
  automaticLoads: SlotSelectionOptions['automaticLoads'],
): Promise<SlotLoadWait | undefined> {
  if (automaticLoads?.size) {
    inputs.hostLoadSelection = Object.fromEntries(automaticLoads);
    // Persist exclusions before waiting when every allowed node is overloaded.
    // A slot that refused the last attempt stays named while this one waits for it.
    const refused = getRun(runId)?.steps.find((step) => step.name === 'find-slot')?.inputs;
    if (refused?.slotClaimWaitReason) inputs.slotClaimWaitReason = refused.slotClaimWaitReason;
    updateRunStep(runId, 'find-slot', { inputs });
    await persistRunNow(getRun(runId)!, 'find-slot host load selection');
  }
  const run = getRun(runId);
  if (run) assertRunDiskRoom(run, slots);
  const slotId = run?.slotId;
  const machine = slots.find((slot) => slot.slot === slotId)?.machine;
  const load = machine ? automaticLoads?.get(machine) : undefined;
  return slotId && load?.skipped ? { slotId, reason: load.reason } : undefined;
}
