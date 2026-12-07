// Typed host-service boundary for run method slot git/shell operations.
import type { SlotVars } from '../core/config.js';
import { shellQuote } from '../core/tmux.js';

/**
 * Read the slot worktree's current HEAD commit SHA.
 * Dynamically imports `../core/exec.js` so test suites mocking `core/exec.js`
 * mid-suite continue to intercept the probe.
 */
export async function readSlotGitHead(vars: SlotVars, timeout = 15_000): Promise<string> {
  const { execOnSlot } = await import('../core/exec.js');
  const result = await execOnSlot(
    vars,
    `git -C ${shellQuote(vars.remoteRepo)} rev-parse HEAD 2>/dev/null`,
    { timeout },
  );
  return result.stdout.trim();
}
