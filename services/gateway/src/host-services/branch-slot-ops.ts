// Typed host-service boundary for dispatch branch-checkout and slot-tracking git commands.
import type { ExecResult } from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';
import type { ExecOnSlotOptions } from '../core/exec.js';

/**
 * Execute a git/shell command on a slot through the host-services boundary.
 * Dynamically imports `../core/exec.js` so test suites mocking `core/exec.js`
 * mid-suite continue to intercept the command.
 */
export async function execSlotGitCommand(
  vars: SlotVars,
  command: string,
  optsOrCwd?: string | ExecOnSlotOptions,
): Promise<ExecResult> {
  const { execOnSlot } = await import('../core/exec.js');
  return optsOrCwd !== undefined ? execOnSlot(vars, command, optsOrCwd) : execOnSlot(vars, command);
}
