import path from 'node:path';

import { shSingleQuote } from '../../../../scripts/lib/shell-quote.mjs';
import type { SlotVars } from '../core/config.js';
import { execOnSlot } from '../core/exec.js';
import { DEFAULT_HARNESS_ROOT, harnessRoot } from '../projects/harness-root.js';

/**
 * Remove the recipe harness from a slot's checkout and confirm it is gone, at the configured root and
 * at the default one a project hook may use regardless. A symlinked parent directory is refused:
 * removing through it would delete a harness outside the checkout.
 */
export async function removeCheckoutRecipeHarness(vars: SlotVars): Promise<void> {
  const quoted = (relative: string) => shSingleQuote(path.posix.join(vars.remoteRepo, relative));
  const commands = [...new Set([DEFAULT_HARNESS_ROOT, harnessRoot()])].map((root) => {
    const parts = root.split('/').filter(Boolean);
    const parents = parts.slice(1).map((_, index) => quoted(parts.slice(0, index + 1).join('/')));
    return [
      ...parents.map(
        (parent) => `{ ! [ -L ${parent} ] || { echo ${parent} is a symlink >&2; false; }; }`,
      ),
      `rm -rf ${quoted(parts.join('/'))}`,
      `! [ -e ${quoted(parts.join('/'))} ]`,
    ].join(' && ');
  });
  const result = await execOnSlot(vars, commands.join(' && '));
  if (result.exitCode !== 0)
    throw new Error(
      `Cannot remove the recipe harness from ${vars.remoteRepo} on ${vars.slotId}: ${result.stderr.trim() || `exit ${result.exitCode}`}`,
    );
}
