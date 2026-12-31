// ADR-088: the checkout of a lead-driven run, read and settled for review and close.
import {
  DEFAULT_BRANCH,
  isSlotIdleBranch,
  type Run,
  type RunUnsavedWork,
} from '@farmslot/protocol';

import { withFarmGitConfig } from '../../core/farm-git.js';
import {
  execOnSlot,
  getProjectField,
  loadProjectVars,
  loadSlotVars,
  type ProjectVars,
  readSlotRow,
  type SlotVars,
} from '../../core/index.js';
import { GatewayMethodError } from '../../core/method-error.js';
import { shellQuote } from '../../core/tmux.js';
import { excludeSlotScaffolding, hasUserSlotChanges } from '../../fleet/slot-scaffolding.js';
import {
  detectLinkedWorktree,
  resolveSlotTrackingBranchFromProject,
} from '../../prepare/slot-tracking.js';

export interface LeadCheckout extends RunUnsavedWork {
  vars: SlotVars;
  project: ProjectVars;
  defaultBranch: string;
  headSha: string;
  /** The branch that holds the run's work. Absent on a detached HEAD or an idle branch. */
  branch?: string;
}

const LISTED_COMMITS = 50;

async function git(checkout: Pick<LeadCheckout, 'vars'>, script: string, timeout = 30_000) {
  const { vars } = checkout;
  const result = await execOnSlot(
    vars,
    withFarmGitConfig(`cd ${shellQuote(vars.remoteRepo)} && ${script}`),
    { timeout, noRetry: true },
  );
  if (result.exitCode !== 0)
    throw new Error(
      `Git failed on ${vars.slotId}: ${(result.stderr || result.stdout).trim().slice(0, 500)}`,
    );
  return result.stdout;
}

/** Paths a person or worker changed; the farm's own files are not work. */
function changedPaths(porcelain: string, project: ProjectVars): string[] {
  const entries = porcelain.split('\0');
  const files: string[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    if (!entry) continue;
    if (hasUserSlotChanges(entry, project.projectJson)) files.push(entry.slice(3));
    // A rename or copy is followed by its old path.
    if (/^[RC]|^.[RC]/.test(entry)) index++;
  }
  return files;
}

/** Reads the run's own checkout. A slot that another run holds is never touched. */
export async function readLeadCheckout(run: Run): Promise<LeadCheckout> {
  if (!run.slotId) throw new GatewayMethodError('INVALID_STATE', 'The run has no checkout yet');
  const row = await readSlotRow(run.slotId);
  if (row?.current_run_id !== run.id)
    throw new GatewayMethodError('INVALID_STATE', `${run.slotId} no longer belongs to this run`);
  const vars = await loadSlotVars(run.slotId);
  const project = await loadProjectVars(run.project);
  await excludeSlotScaffolding(vars, project.projectJson);
  const defaultBranch = getProjectField(project.projectJson, 'default_branch') || DEFAULT_BRANCH;
  const [read, linked] = await Promise.all([
    git(
      { vars },
      `git rev-parse HEAD && { git symbolic-ref --short -q HEAD || echo; } && git status --porcelain=v1 -z --untracked-files=all`,
    ),
    detectLinkedWorktree(vars),
  ]);
  const [headSha = '', branch = '', ...rest] = read.split('\n');
  const tracking = resolveSlotTrackingBranchFromProject(project.projectJson, vars, project, linked);
  const commits = await git(
    { vars },
    `git log -n ${LISTED_COMMITS} --format='%H %s' HEAD --not --remotes`,
  );
  return {
    vars,
    project,
    defaultBranch,
    headSha,
    ...(branch && !isSlotIdleBranch(branch, tracking, defaultBranch, linked) ? { branch } : {}),
    files: changedPaths(rest.join('\n'), project),
    commits: commits
      .split('\n')
      .filter(Boolean)
      .map((line) => ({ sha: line.slice(0, 40), subject: line.slice(41) })),
  };
}

/**
 * Whether the commits are really published, asked of the remote: a remote-tracking ref can outlive
 * its deleted branch. Returns the checkout with its true unpushed commits, or why that is unknown.
 */
export async function verifyPublication(
  checkout: LeadCheckout,
  ownerRunId: string,
): Promise<LeadCheckout & { unverified?: string }> {
  const { inspectSlotWorkspace } = await import('../slot/workspace.js');
  let publication: string;
  let error: string | undefined;
  try {
    ({ publication, error } = await inspectSlotWorkspace(checkout.vars.slotId, {
      fetch: true,
      ownerRunId,
    }));
  } catch (failure) {
    // No remote answer is a real state for the lead to decide on, not a crash.
    publication = 'unknown';
    error = failure instanceof Error ? failure.message : String(failure);
  }
  if (['baseline', 'merged', 'pushed'].includes(publication)) return { ...checkout, commits: [] };
  if (publication === 'unknown')
    return { ...checkout, unverified: error ?? 'the remote did not answer' };
  if (checkout.commits.length) return checkout;
  const listed = await git(
    checkout,
    `git log -n ${LISTED_COMMITS} --format='%H %s' ${shellQuote(`origin/${checkout.defaultBranch}`)}..HEAD`,
  );
  return {
    ...checkout,
    commits: listed
      .split('\n')
      .filter(Boolean)
      .map((line) => ({ sha: line.slice(0, 40), subject: line.slice(41) })),
  };
}

/** Writes the checkout's difference from `base`, new files included. The index stays as it was. */
export async function writeCheckoutDiff(
  checkout: LeadCheckout,
  base: string,
  target: string,
): Promise<void> {
  await git(
    checkout,
    `index=$(mktemp) && trap 'rm -f "$index"' EXIT && cp "$(git rev-parse --git-path index)" "$index" && ` +
      `mkdir -p "$(dirname ${shellQuote(target)})" && GIT_INDEX_FILE="$index" git add -A && ` +
      `GIT_INDEX_FILE="$index" git diff --cached --binary ${shellQuote(base)} > ${shellQuote(target)}`,
    120_000,
  );
}

/** Puts the checkout back on the commit it holds. Ignored files such as node_modules stay. */
export async function dropUncommittedFiles(checkout: LeadCheckout): Promise<void> {
  await git(checkout, 'git reset -q --hard HEAD && git clean -fdq', 120_000);
}

/** Leaves the run's branch for the default branch, then deletes or names the work left behind. */
export async function leaveRunBranch(
  checkout: LeadCheckout,
  options: { keepAs?: string; deleteBranch?: string },
): Promise<void> {
  const steps = [
    ...(options.keepAs
      ? [`git branch -f ${shellQuote(options.keepAs)} ${shellQuote(checkout.headSha)}`]
      : []),
    `git checkout -q --detach ${shellQuote(`origin/${checkout.defaultBranch}`)}`,
    // A repeated close finds the branch already gone.
    ...(options.deleteBranch
      ? [
          `{ ! git show-ref --verify --quiet ${shellQuote(`refs/heads/${options.deleteBranch}`)} || git branch -q -D ${shellQuote(options.deleteBranch)}; }`,
        ]
      : []),
  ];
  await git(checkout, steps.join(' && '), 120_000);
}
