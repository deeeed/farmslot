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
import { runLeadCheckoutProgram } from '../../host-services/lead-checkout-command.js';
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
  /** Git trees of the commit, of every file a close would remove, and of what is staged. */
  headTree: string;
  workTree: string;
  indexTree: string;
  /** The published commit a close without a PR leaves the checkout on. */
  targetSha?: string;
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

/** Where a close leaves the checkout: on the run's branch for its PR, else on the default branch. */
export type LeadCheckoutEnd = 'branch' | 'default';

/**
 * Reads the run's own checkout. A slot that another run holds is never touched. A close names where
 * it will leave the checkout, so ignored files it would expose there count as the run's files too.
 */
export async function readLeadCheckout(run: Run, end?: LeadCheckoutEnd): Promise<LeadCheckout> {
  const slotEpoch = await heldSlotEpoch(run);
  const vars = await loadSlotVars(run.slotId!);
  const project = await loadProjectVars(run.project);
  await excludeSlotScaffolding(vars, project.projectJson);
  const defaultBranch = getProjectField(project.projectJson, 'default_branch') || DEFAULT_BRANCH;
  const [read, linked] = await Promise.all([
    runLeadCheckoutProgram(vars, 'read', {
      settles: Boolean(end),
      ...(end === 'default' ? { target: `origin/${defaultBranch}` } : {}),
    }),
    detectLinkedWorktree(vars),
  ]);
  const { branch, status, hidden, ...trees } = read;
  const tracking = resolveSlotTrackingBranchFromProject(project.projectJson, vars, project, linked);
  const commits = await git(
    { vars },
    `git log -n ${LISTED_COMMITS} --format='%H %s' HEAD --not --remotes`,
  );
  return {
    vars,
    project,
    defaultBranch,
    slotEpoch,
    ...trees,
    ...(branch && !isSlotIdleBranch(branch, tracking, defaultBranch, linked) ? { branch } : {}),
    files: changedPaths(status + hidden.map((file) => `?? ${file}\0`).join(''), project),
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
export function sameWork(
  a: Pick<LeadCheckout, 'headSha' | 'branch' | 'workTree' | 'indexTree'>,
  b: Pick<LeadCheckout, 'headSha' | 'branch' | 'workTree' | 'indexTree'>,
): boolean {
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
  const changed = async (from: string, filter = '') =>
    (
      await git(
        checkout,
        `git diff --no-renames ${filter} --name-only -z ${shellQuote(from)} ${shellQuote(checkout.workTree)}`,
      )
    )
      .split('\0')
      .filter(Boolean);
  const [left, unrecorded] = await Promise.all([
    changed(checkout.headTree),
    // Git killed halfway through a restore leaves files missing. Those hold no work to lose.
    changed(recorded.workTree, '--diff-filter=d'),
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

/** Writes what is staged, when neither the commit nor the files hold it. */
export async function writeStagedDiff(checkout: LeadCheckout, target: string): Promise<void> {
  await git(
    checkout,
    `mkdir -p "$(dirname ${shellQuote(target)})" && git diff --cached --binary HEAD > ${shellQuote(target)}`,
    120_000,
  );
}

/**
 * Drops the recorded files, then leaves the run's branch for the default branch and names or
 * deletes the work left behind. One command that first checks the checkout is still the one that
 * was read. `token` names the fence that covers it.
 */
export async function settleCheckout(
  checkout: LeadCheckout,
  token: string,
  leave: { keepAs?: string; deleteBranch?: { name: string; headSha: string } } | undefined,
): Promise<void> {
  const { headSha, headTree, workTree, indexTree, targetSha } = checkout;
  await runLeadCheckoutProgram(checkout.vars, 'settle', {
    token,
    expect: { headSha, workTree, indexTree },
    headTree,
    dropFiles: checkout.files.length > 0,
    ...(leave ? { leave: { ...leave, targetSha } } : {}),
  });
}
