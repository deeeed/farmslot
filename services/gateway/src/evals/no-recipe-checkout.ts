import path from 'node:path';

import { type Run, selectsNoRecipes } from '@farmslot/protocol';

import { loadSlotVars } from '../core/config.js';
import { removeSlotDirectory } from '../host-services/slot-directory-ops.js';
import { harnessRoot } from '../projects/harness-root.js';

/**
 * Leave a no-recipe trial's worker no harness in its checkout. Project hooks (preflight, unlock) may
 * install one while they prepare the app, so this runs after them, before every dispatch. The
 * slot's own copy is parked in the capsule by isolation and returns on restore.
 */
export async function removeUnselectedRecipeHarness(
  run: Pick<Run, 'slotId' | 'engineState'>,
): Promise<void> {
  if (!run.slotId || !selectsNoRecipes(run.engineState?.evalExperiment)) return;
  const vars = await loadSlotVars(run.slotId);
  await removeSlotDirectory(vars, path.posix.join(vars.remoteRepo, harnessRoot()));
}
