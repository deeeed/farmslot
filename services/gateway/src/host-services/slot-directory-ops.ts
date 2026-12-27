import { shSingleQuote } from '../../../../scripts/lib/shell-quote.mjs';
import type { SlotVars } from '../core/config.js';
import { execOnSlot } from '../core/exec.js';

/** Remove one directory on a slot and confirm it is gone. */
export async function removeSlotDirectory(vars: SlotVars, directory: string): Promise<void> {
  const target = shSingleQuote(directory);
  const result = await execOnSlot(vars, `rm -rf ${target} && ! [ -e ${target} ]`);
  if (result.exitCode !== 0)
    throw new Error(
      `cannot remove ${directory} on ${vars.slotId}: ${result.stderr.trim() || `exit ${result.exitCode}`}`,
    );
}
