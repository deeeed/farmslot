import { type Run, selectsNoRecipes } from '@farmslot/protocol';

import { loadSlotVars, type SlotVars } from '../core/config.js';
import { removeCheckoutRecipeHarness } from '../host-services/recipe-harness-ops.js';

/**
 * Leave a no-recipe trial's worker no harness in its checkout. A project hook may have installed one
 * while it prepared the app; the slot's own copy is parked in the capsule until the restore. Call it
 * only once the checkout is verified to be this trial's.
 */
export async function removeUnselectedRecipeHarness(
  run: Pick<Run, 'slotId' | 'engineState'>,
  launchVars?: SlotVars,
): Promise<void> {
  if (!run.slotId || !selectsNoRecipes(run.engineState?.evalExperiment)) return;
  await removeCheckoutRecipeHarness(launchVars ?? (await loadSlotVars(run.slotId)));
}
