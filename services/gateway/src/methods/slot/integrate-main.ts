// Prepare's opt-in integration of the default branch into the work branch (`mergeMain`).
import type { ExecResult } from '@farmslot/protocol';

import { withFarmGitConfig } from '../../core/farm-git.js';
import { shellQuote } from '../../core/tmux.js';
import { integrateMainCommands } from '../../prepare/git-cleanup-commands.js';
import { type MergeMainStrategy, remoteBranchRefspec } from '../../prepare/slot-tracking.js';

export interface IntegrateMainInput {
  slotId: string;
  repo: string;
  branch: string;
  defaultBranch: string;
  strategy: MergeMainStrategy;
  /** review-pr: a failed integration falls back to reviewing the branch at origin. */
  softFail: boolean;
  linkedWorktree: boolean;
  git: (operation: string, command: string) => Promise<ExecResult>;
  mutateGit: (operation: string, command: string, targetTrees: string[]) => Promise<ExecResult>;
  step: (detail: string) => void;
}

const CONFLICT = /CONFLICT|could not apply|patch failed|merge failed/i;

const tail = ({ stdout, stderr }: ExecResult) =>
  stderr.trim().slice(-200) || stdout.trim().slice(-200) || 'unknown error';

/** Rebases or merges the default branch in. Git's exit status decides; its text only says why. */
export async function integrateMain(input: IntegrateMainInput): Promise<void> {
  const { branch, defaultBranch, git, repo, slotId, softFail, step, strategy } = input;
  const base = `origin/${defaultBranch}`;
  const commands = integrateMainCommands(repo, defaultBranch, shellQuote);
  const reviewOriginInstead = async (why: string) => {
    const reset = await input.mutateGit(
      'reset-integration-branch',
      `cd ${shellQuote(repo)} && git checkout ${shellQuote(branch)} && git reset --hard ${shellQuote(`origin/${branch}`)}`,
      [`origin/${branch}`],
    );
    if (reset.exitCode !== 0)
      throw new Error(
        `${why}, and ${slotId} (${repo}) could not go back to origin/${branch}: ${tail(reset)}`,
      );
    step(`${why} — reviewing branch at origin/${branch} instead`);
  };

  step(`Fetching ${base} before integrate-main...`);
  const fetched = await git(
    'fetch-integration-default',
    withFarmGitConfig(
      `cd ${shellQuote(repo)} && git fetch origin ${shellQuote(remoteBranchRefspec(defaultBranch))}`,
    ),
  );
  if (fetched.exitCode !== 0) {
    if (softFail) return reviewOriginInstead(`Fetch ${base} failed (${tail(fetched)})`);
    throw new Error(
      `git fetch origin ${defaultBranch} failed on ${slotId} (${repo}): ${tail(fetched)}`,
    );
  }

  const rebase = strategy === 'rebase';
  const name = rebase ? 'Rebase' : 'Merge';
  step(rebase ? `Rebasing ${branch} onto ${base}...` : `Merging ${base}...`);
  const result = await git(strategy, withFarmGitConfig(commands[strategy]));
  if (result.exitCode === 0)
    return step(rebase ? `Rebased ${branch} onto ${base}` : `Merged ${base} into ${branch}`);

  await git(
    `abort-${strategy}`,
    withFarmGitConfig(rebase ? commands.abortRebase : commands.abortMerge(input.linkedWorktree)),
  );
  const conflicted = CONFLICT.test(result.stdout + result.stderr);
  if (softFail)
    return reviewOriginInstead(
      conflicted ? `${name} of ${base} conflicted` : `${name} of ${base} failed (${tail(result)})`,
    );
  throw new Error(
    conflicted
      ? `${name} conflict — PR author must rebase/merge ${defaultBranch}`
      : `git ${strategy} ${base} failed on ${slotId} (${repo}): ${tail(result)}`,
  );
}
