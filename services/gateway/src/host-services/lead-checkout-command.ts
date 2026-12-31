// ADR-088: runs the lead checkout program on a slot's host.
import { execOnSlot } from '../core/exec.js';
import { withFarmGitConfig } from '../core/farm-git.js';
import { farmNodeCommand } from '../core/farm-node.js';
import type { SlotVars } from '../core/index.js';
import { shellQuote } from '../core/tmux.js';

import { LEAD_CHECKOUT_PROGRAM, LEAD_SETTLE_TIMEOUT_MS } from './lead-checkout-program.js';

interface LeadCheckoutOps {
  read: {
    input: { settles: boolean; target?: string };
    output: {
      headSha: string;
      targetSha?: string;
      targetTree?: string;
      /** Empty on a detached HEAD. */
      branch: string;
      headTree: string;
      workTree: string;
      indexTree: string;
      /** `git status --porcelain=v1 -z`. */
      status: string;
      /** Ignored paths that would lose their ignore rule or be written over. */
      hidden: string[];
    };
  };
  unrecorded: {
    input: {
      recorded: { workTree: string; indexTree: string };
      headTree: string;
      workTree: string;
      targetTree?: string;
    };
    output: string[];
  };
  settle: {
    input: {
      token: string;
      expect: { headSha: string; workTree: string; indexTree: string };
      headTree: string;
      dropFiles: boolean;
      leave?: {
        targetSha?: string;
        keepAs?: string;
        deleteBranch?: { name: string; headSha: string };
      };
    };
    output: Record<string, never>;
  };
  probe: { input: { token: string }; output: { running: boolean; pid?: number } };
}

export async function runLeadCheckoutProgram<Op extends keyof LeadCheckoutOps>(
  vars: SlotVars,
  op: Op,
  input: LeadCheckoutOps[Op]['input'],
): Promise<LeadCheckoutOps[Op]['output']> {
  const program = farmNodeCommand(
    `-e ${shellQuote(LEAD_CHECKOUT_PROGRAM)} ${shellQuote(JSON.stringify({ ...input, op, timeoutMs: LEAD_SETTLE_TIMEOUT_MS }))}`,
    vars,
  );
  const result = await execOnSlot(
    vars,
    withFarmGitConfig(`cd ${shellQuote(vars.remoteRepo)} && ${program}`),
    {
      timeout: op === 'probe' ? 15_000 : LEAD_SETTLE_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      noRetry: true,
      selectNodeSupport: false,
    },
  );
  if (result.exitCode !== 0)
    throw new Error(
      `Git failed on ${vars.slotId}: ${(result.stderr || result.stdout).trim().slice(0, 800)}`,
    );
  return JSON.parse(result.stdout);
}
