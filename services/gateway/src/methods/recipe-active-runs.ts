import { onSlotReset } from '../core/state.js';
import { assertSlotNotFenced } from '../device-control/fence.js';

/** One recipe execution a slot is running, from admission until its process closeout is confirmed. */
export interface ActiveRerun {
  requestId: string;
  abortController: AbortController;
  unconfirmed?: boolean;
}

/** Starts the `held_reason` of a slot whose recipe process may still run; it outlives a restart. */
export const UNCONFIRMED_RECIPE_CLOSEOUT = 'Recipe process closeout unconfirmed: ';

export const activeReruns = new Map<string, ActiveRerun>();
onSlotReset((slotId) => {
  if (activeReruns.get(slotId)?.unconfirmed) activeReruns.delete(slotId);
});

export function releaseRecipeTracking(slotId: string, active: ActiveRerun): void {
  if (!active.unconfirmed && activeReruns.get(slotId) === active) activeReruns.delete(slotId);
}

export function assertRecipeSlotFree(slotId: string): void {
  assertSlotNotFenced(slotId);
  const active = activeReruns.get(slotId);
  if (active) {
    throw new Error(`Recipe rerun already active on ${slotId} (requestId: ${active.requestId})`);
  }
}

/** Aborts the slot's recipe. True once none is tracked: its closeout is then confirmed. */
export function stopSlotRecipe(slotId: string): boolean {
  const active = activeReruns.get(slotId);
  if (!active?.unconfirmed) active?.abortController.abort();
  return !active;
}
