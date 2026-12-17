// Operator-directed pushes: publication the guarded execute did not produce. A lead may
// direct a merge of the publication base instead of the guarded rebase, a plain
// fast-forward, or a follow-up PR on a branch that does not exist yet. Each mode names
// exactly what it accepts, and every push is leased to the remote head it checked.
import { GitPushTimeoutError } from '../../scripts/farm-git.cjs';

import {
  assertCIFixScope,
  type CIFixScope,
  type OrdinaryBranchMaintenanceRequest,
} from './branch-update.js';
import {
  ancestor,
  BranchMaintenanceRefusal,
  fetchHeads,
  git,
  normalizeMaintenanceBranch,
  ref,
  refuse,
  sha,
} from './branch-update-git.js';

export const BRANCH_PUSH_MODES = ['fast-forward', 'merge', 'new-branch'] as const;
export type BranchPushMode = (typeof BRANCH_PUSH_MODES)[number];

export interface DirectedBranchPushRequest extends OrdinaryBranchMaintenanceRequest {
  mode: BranchPushMode;
}

/**
 * Push HEAD of `branch` in an operator-directed mode, returning the pushed head.
 * - `fast-forward`: HEAD descends from the remote branch, with no merge commits.
 * - `merge`: as fast-forward, except merge commits may bring in the publication base
 *   (every non-first parent is in `origin/<baseRef>`) and nothing else.
 * - `new-branch`: the branch must not exist on origin, so nothing on the remote is replaced.
 */
export function pushDirectedBranch(request: DirectedBranchPushRequest, ciFixScope?: CIFixScope) {
  const { repo, mode } = request;
  if (!BRANCH_PUSH_MODES.includes(mode)) refuse('PUSH_MODE_INVALID');
  const branch = normalizeMaintenanceBranch(request.branch);
  const baseRef = normalizeMaintenanceBranch(request.baseRef);
  if (git(repo, ['branch', '--show-current']).trim() !== branch) refuse('BRANCH_CHANGED');
  if (git(repo, ['status', '--porcelain'])) refuse('UNCOMMITTED_CHANGES');
  const newBranch = mode === 'new-branch';
  // A new branch has no remote ref to fetch; its empty lease requires it to stay absent.
  if (newBranch) git(repo, ['check-ref-format', `refs/heads/${branch}`]);
  fetchHeads(repo, ...(newBranch ? [baseRef] : [branch, baseRef]));
  const head = sha(git(repo, ['rev-parse', 'HEAD']).trim());
  // An empty lease is git's "the ref must not exist yet".
  const lease = newBranch ? '' : ref(repo, branch);
  if (!newBranch) {
    if (!ancestor(repo, lease, head)) refuse('PUSH_NOT_FAST_FORWARD');
    const merges = git(repo, ['rev-list', '--merges', '--parents', `${lease}..${head}`])
      .split('\n')
      .filter(Boolean);
    if (merges.length && mode !== 'merge') refuse('UNVERIFIED_MERGE');
    const target = merges.length ? ref(repo, baseRef) : '';
    for (const merge of merges)
      if (
        !merge
          .split(' ')
          .slice(2)
          .every((parent) => ancestor(repo, parent, target))
      )
        refuse('UNVERIFIED_MERGE');
  }
  if (ciFixScope) assertCIFixScope(repo, ciFixScope, head);
  let pushed: string;
  try {
    pushed = git(repo, [
      'push',
      '--porcelain',
      'origin',
      `${head}:refs/heads/${branch}`,
      `--force-with-lease=refs/heads/${branch}:${lease}`,
    ]);
  } catch (error) {
    if (error instanceof GitPushTimeoutError) throw error;
    throw new BranchMaintenanceRefusal('PUSH_REFUSED', error);
  }
  // Git accepts an empty lease when the branch already sits at this exact commit and reports
  // it up to date (`=`). A new branch counts only when git says it created the ref (`*`).
  if (newBranch && !pushed.split('\n').some((line) => line.startsWith(`*\t${head}:`)))
    refuse('PUSH_REFUSED');
  return head;
}
