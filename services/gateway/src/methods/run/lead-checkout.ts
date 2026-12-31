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
  SLOT_PHASE_RELEASING,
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
  /** The slot assignment this was read under. */
  slotEpoch: number;
  /** Git trees of the commit, of the files as they are, and of what is staged. */
  headTree: string;
  workTree: string;
  indexTree: string;
  /** A file is staged and changed again since, so one patch cannot hold both versions. */
  restaged: boolean;
  /** The branch that holds the run's work. Absent on a detached HEAD or an idle branch. */
  branch?: string;
}

const LISTED_COMMITS = 50;

/** Stores every file, new ones included, as a tree. The real index stays as it was. */
const WORK_TREE =
  'index=$(mktemp) && cp "$(git rev-parse --git-path index)" "$index" && ' +
  'GIT_INDEX_FILE="$index" git add -A && GIT_INDEX_FILE="$index" git write-tree; rm -f "$index"';
/** An index with merge conflicts has no tree; its listing still identifies it. */
const INDEX_TREE = 'git write-tree 2>/dev/null || git ls-files -s | git hash-object --stdin';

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

/** The slot assignment the run holds. Another run's hold, handoff or cleanup is a refusal. */
async function heldSlotEpoch(run: Run): Promise<number> {
  if (!run.slotId) throw new GatewayMethodError('INVALID_STATE', 'The run has no checkout yet');
  const row = await readSlotRow(run.slotId);
  if (
    row?.current_run_id !== run.id ||
    row.handoff_run_id ||
    row.phase === SLOT_PHASE_RELEASING ||
    (row.cleanup_run_id && row.cleanup_run_id !== run.id)
  )
    throw new GatewayMethodError('INVALID_STATE', `${run.slotId} no longer belongs to this run`);
  return Number(row.slot_epoch) || 0;
}

/** Asked again right before the checkout changes: saving its evidence takes seconds. */
export async function assertStillHeld(run: Run, checkout: LeadCheckout): Promise<void> {
  if ((await heldSlotEpoch(run)) !== checkout.slotEpoch)
    throw new GatewayMethodError('INVALID_STATE', `${run.slotId} was assigned again`);
}

/** Reads the run's own checkout. A slot that another run holds is never touched. */
export async function readLeadCheckout(run: Run): Promise<LeadCheckout> {
  const slotEpoch = await heldSlotEpoch(run);
  const vars = await loadSlotVars(run.slotId!);
  const project = await loadProjectVars(run.project);
  await excludeSlotScaffolding(vars, project.projectJson);
  const defaultBranch = getProjectField(project.projectJson, 'default_branch') || DEFAULT_BRANCH;
  const [read, linked] = await Promise.all([
    git(
      { vars },
      `git rev-parse HEAD && { git symbolic-ref --short -q HEAD || echo; } && git rev-parse 'HEAD^{tree}' && ` +
        `echo "$(${WORK_TREE})" && echo "$(${INDEX_TREE})" && git status --porcelain=v1 -z --untracked-files=all`,
      120_000,
    ),
    detectLinkedWorktree(vars),
  ]);
  const [headSha = '', branch = '', headTree = '', workTree = '', indexTree = '', ...rest] =
    read.split('\n');
  if (![headTree, workTree, indexTree].every((tree) => /^[0-9a-f]{40,64}$/.test(tree)))
    throw new Error(`Could not read the files of ${vars.slotId}`);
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
    headTree,
    workTree,
    indexTree,
    slotEpoch,
    restaged: rest
      .join('\n')
      .split('\0')
      .some((entry) => /^[MADRCT][MDT] /.test(entry)),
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

/** Whether nothing in the checkout, staged or not, changed between two reads. */
export function sameWork(a: LeadCheckout, b: LeadCheckout): boolean {
  return (
    a.headSha === b.headSha &&
    a.branch === b.branch &&
    a.workTree === b.workTree &&
    a.indexTree === b.indexTree
  );
}

/**
 * Whether an interrupted close may go on here. Every change still in the checkout must be one the
 * close recorded, or the checkout must already have left for published work.
 */
export async function onlyRecordedWork(
  checkout: LeadCheckout,
  recorded: { headSha?: string; workTree?: string; indexTree?: string },
): Promise<boolean> {
  if (checkout.headSha !== recorded.headSha) {
    if (checkout.branch || checkout.files.length) return false;
    const published = `git merge-base --is-ancestor HEAD ${shellQuote(`origin/${checkout.defaultBranch}`)}`;
    return (await git(checkout, `if ${published}; then echo yes; fi`)).trim() === 'yes';
  }
  if (!checkout.files.length) return true;
  if (!recorded.workTree) return false;
  if (![recorded.indexTree, checkout.headTree].includes(checkout.indexTree)) return false;
  const changed = async (from: string) =>
    (
      await git(
        checkout,
        `git diff --no-renames --name-only -z ${shellQuote(from)} ${shellQuote(checkout.workTree)}`,
      )
    )
      .split('\0')
      .filter(Boolean);
  const [left, unrecorded] = await Promise.all([
    changed(checkout.headTree),
    changed(recorded.workTree),
  ]);
  return !left.some((file) => unrecorded.includes(file));
}

/** Writes the difference between `base` and the files as they were read, new ones included. */
export async function writeCheckoutDiff(
  checkout: LeadCheckout,
  base: string,
  target: string,
): Promise<void> {
  await git(
    checkout,
    `mkdir -p "$(dirname ${shellQuote(target)})" && ` +
      `git diff --binary ${shellQuote(base)} ${shellQuote(checkout.workTree)} > ${shellQuote(target)}`,
    120_000,
  );
}

/** Writes the staged version of the files, for those changed again after staging. */
export async function writeStagedDiff(checkout: LeadCheckout, target: string): Promise<void> {
  await git(
    checkout,
    `mkdir -p "$(dirname ${shellQuote(target)})" && git diff --cached --binary HEAD > ${shellQuote(target)}`,
    120_000,
  );
}

/**
 * Drops the uncommitted files, then leaves the run's branch for the default branch and names or
 * deletes the work left behind. Ignored files such as node_modules stay. Runs in one shell that
 * first checks the checkout is still the one that was read.
 */
export async function settleCheckout(
  checkout: LeadCheckout,
  leave: { keepAs?: string; deleteBranch?: { name: string; headSha: string } } | undefined,
): Promise<void> {
  const unchanged =
    `[ "$(git rev-parse HEAD)" = ${shellQuote(checkout.headSha)} ] && ` +
    `[ "$(${WORK_TREE})" = ${shellQuote(checkout.workTree)} ] && ` +
    `[ "$(${INDEX_TREE})" = ${shellQuote(checkout.indexTree)} ]`;
  const steps = [
    `{ { ${unchanged}; } || { echo 'The checkout changed since it was read' >&2; exit 1; }; }`,
    ...(checkout.files.length ? ['git reset -q --hard HEAD', 'git clean -fdq'] : []),
  ];
  if (leave) {
    const { keepAs, deleteBranch } = leave;
    if (keepAs) steps.push(`git branch -f ${shellQuote(keepAs)} ${shellQuote(checkout.headSha)}`);
    steps.push(`git checkout -q --detach ${shellQuote(`origin/${checkout.defaultBranch}`)}`);
    // Only the commit the close recorded: a repeat finds the branch gone, a moved branch stays.
    if (deleteBranch)
      steps.push(
        `{ [ "$(git rev-parse -q --verify ${shellQuote(`refs/heads/${deleteBranch.name}`)})" != ${shellQuote(deleteBranch.headSha)} ] || git branch -q -D ${shellQuote(deleteBranch.name)}; }`,
      );
  }
  await git(checkout, steps.join(' && '), 120_000);
}
