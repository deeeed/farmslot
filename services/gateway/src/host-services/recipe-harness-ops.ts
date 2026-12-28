import path from 'node:path';

import { shSingleQuote } from '../../../../scripts/lib/shell-quote.mjs';
import type { SlotVars } from '../core/config.js';
import { execOnSlot } from '../core/exec.js';
import { DEFAULT_HARNESS_ROOT, harnessRoot } from '../projects/harness-root.js';

/** Prepared recipe overlay, and the evidence of recipe runs and calls such as a smoke check. */
const RECIPE_METADATA_ROOTS = ['overlay', 'runs', 'calls'].map((name) => `temp/recipe/${name}`);

/** Every recipe path removed from a no-recipe trial's checkout, so isolation parks each one first. */
export function recipeCheckoutRoots(): string[] {
  const roots = [DEFAULT_HARNESS_ROOT, harnessRoot(), ...RECIPE_METADATA_ROOTS];
  return [...new Set(roots.map((root) => root.split('/').filter(Boolean).join('/')))];
}

/**
 * Remove the recipe harness and prepared recipe metadata from a slot's checkout and confirm they are
 * gone. The harness goes at the configured root and at the default one a project hook may use
 * regardless; its `verify` directory holds the prepared smoke evidence. `temp/recipe/runtime` stays:
 * the running app uses it. A symlinked parent directory is refused: removing through it would delete
 * files outside the checkout.
 */
export async function removeCheckoutRecipeHarness(vars: SlotVars): Promise<void> {
  const quoted = (relative: string) => shSingleQuote(path.posix.join(vars.remoteRepo, relative));
  const commands = recipeCheckoutRoots().map((root) => {
    const parts = root.split('/');
    const parents = parts.slice(1).map((_, index) => quoted(parts.slice(0, index + 1).join('/')));
    return [
      ...parents.map(
        (parent) => `{ ! [ -L ${parent} ] || { echo ${parent} is a symlink >&2; false; }; }`,
      ),
      `rm -rf ${quoted(root)}`,
      `! [ -e ${quoted(root)} ]`,
      `! [ -L ${quoted(root)} ]`,
    ].join(' && ');
  });
  const result = await execOnSlot(vars, commands.join(' && '));
  if (result.exitCode !== 0)
    throw new Error(
      `Cannot remove the recipe harness from ${vars.remoteRepo} on ${vars.slotId}: ${result.stderr.trim() || `exit ${result.exitCode}`}`,
    );
}
