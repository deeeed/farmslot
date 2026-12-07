import type { ExecResult } from '@farmslot/protocol';

import { type SlotVars } from '../core/config.js';
import { withFarmGitConfig } from '../core/farm-git.js';
import { shellQuote } from '../core/tmux.js';

import { FETCH_MAINTENANCE_COMMAND } from './git-cleanup-commands.js';
import { remoteBranchRefspec } from './slot-tracking.js';

export interface CreateMissingReplayBranchInput {
  vars: SlotVars;
  branch: string;
  defaultBranch: string;
  forbidRemoteBranch?: boolean;
  /** Checkout the resolved frozen start ref (e.g. QA headSha) instead of the moving remote tip. */
  useFrozenStartRef?: boolean;
  execGit: (operation: string, vars: SlotVars, command: string) => Promise<ExecResult>;
  mutateGit: (operation: string, command: string, targetTrees?: string[]) => Promise<ExecResult>;
  noteGitMaintenance: (stdout: string) => void;
  resolveRequestedStartRef: () => Promise<void>;
  resolveStackBase: () => Promise<void>;
  getResolvedBase: () => string;
  step: (phase: string, detail: string) => void;
}

/**
 * Recreate a missing local branch for an authorized replay only after verifying
 * whether `origin` already publishes it. If `origin` holds the branch, check out
 * `origin/<branch>` instead of creating a fresh branch from the default base;
 * fail closed when remote verification fails.
 */
export async function createMissingReplayBranch(
  input: CreateMissingReplayBranchInput,
): Promise<{ replayBranchOnOrigin: boolean }> {
  const {
    vars,
    branch,
    defaultBranch,
    execGit,
    mutateGit,
    noteGitMaintenance,
    resolveRequestedStartRef,
    resolveStackBase,
    getResolvedBase,
    step,
  } = input;
  const remoteProbe = await execGit(
    'probe-missing-replay-remote-branch',
    vars,
    withFarmGitConfig(
      `git -C ${shellQuote(vars.remoteRepo)} ls-remote --exit-code --heads origin ${shellQuote(`refs/heads/${branch}`)}`,
    ),
  );
  if (remoteProbe.exitCode !== 0 && remoteProbe.exitCode !== 2) {
    throw new Error(
      `Replay could not verify whether origin has ${branch} on ${vars.slotId}: ${(remoteProbe.stderr || remoteProbe.stdout).trim().slice(-200)}`,
    );
  }
  if (remoteProbe.exitCode === 0) {
    if (input.forbidRemoteBranch) {
      throw new Error(
        `Replay with a requested start ref cannot reuse published remote branch ${branch} on origin — omit startRef or pick a fresh branch`,
      );
    }
    const fetchBranch = await execGit(
      'fetch-missing-replay-remote-branch',
      vars,
      withFarmGitConfig(
        `cd ${shellQuote(vars.remoteRepo)} && { ${FETCH_MAINTENANCE_COMMAND}; } && git fetch origin ${shellQuote(remoteBranchRefspec(branch))}`,
      ),
    );
    noteGitMaintenance(fetchBranch.stdout);
    if (fetchBranch.exitCode !== 0) {
      throw new Error(
        `Replay remote branch fetch failed: ${fetchBranch.stderr || fetchBranch.stdout}`,
      );
    }
    if (input.useFrozenStartRef) await resolveRequestedStartRef();
    const targetRef = input.useFrozenStartRef ? getResolvedBase() : `origin/${branch}`;
    const checkoutRemote = await mutateGit(
      'checkout-missing-replay-remote-branch',
      `git -C ${shellQuote(vars.remoteRepo)} checkout -b ${shellQuote(branch)} ${shellQuote(targetRef)}`,
      [targetRef],
    );
    if (checkoutRemote.exitCode !== 0) {
      throw new Error(
        `Replay branch checkout from ${targetRef} failed: ${checkoutRemote.stderr || checkoutRemote.stdout}`,
      );
    }
    step('branch', `Restored ${branch} from ${targetRef} during replay`);
    return { replayBranchOnOrigin: true };
  }

  // Confirmed absent on origin: create without reset/clean or deleting refs.
  const fetch = await execGit(
    'fetch-replay-default',
    vars,
    withFarmGitConfig(
      `cd ${shellQuote(vars.remoteRepo)} && { ${FETCH_MAINTENANCE_COMMAND}; } && git fetch origin ${shellQuote(remoteBranchRefspec(defaultBranch))}`,
    ),
  );
  noteGitMaintenance(fetch.stdout);
  if (fetch.exitCode !== 0)
    throw new Error(`Replay base fetch failed: ${fetch.stderr || fetch.stdout}`);
  await resolveRequestedStartRef();
  await resolveStackBase();
  const base = getResolvedBase();
  const create = await mutateGit(
    'create-replay-branch',
    `git -C ${shellQuote(vars.remoteRepo)} checkout -b ${shellQuote(branch)} ${shellQuote(base)}`,
    [base],
  );
  if (create.exitCode !== 0)
    throw new Error(`Replay branch creation failed: ${create.stderr || create.stdout}`);
  step('branch', `Created ${branch} after prepare failed before branch setup`);
  return { replayBranchOnOrigin: false };
}
