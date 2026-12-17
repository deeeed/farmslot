// Operator-directed pushes: publication the guarded execute did not produce. A lead may
// direct a merge of the publication base instead of the guarded rebase, a plain
// fast-forward, or a follow-up PR on a branch that does not exist yet. Each mode names
// exactly what it accepts, and every push is leased to the remote head it checked.
import { GitPushTimeoutError } from '../../scripts/farm-git.cjs';

import {
  ancestor,
  assertCIFixScope,
  BranchMaintenanceRefusal,
  type CIFixScope,
  fetchHeads,
  git,
  normalizeMaintenanceBranch,
  type OrdinaryBranchMaintenanceRequest,
  ref,
  refuse,
  sha,
} from './branch-update.js';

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
  // A new branch has no remote ref to fetch; its lease below requires it to stay absent.
  fetchHeads(repo, mode === 'new-branch' ? baseRef : branch, baseRef);
  const head = sha(git(repo, ['rev-parse', 'HEAD']).trim());
  const target = ref(repo, baseRef);
  // An empty lease is git's "the ref must not exist yet".
  let lease = '';
  if (mode !== 'new-branch') {
    lease = ref(repo, branch);
    if (!ancestor(repo, lease, head)) refuse('PUSH_NOT_FAST_FORWARD');
    for (const merge of git(repo, ['rev-list', '--merges', '--parents', `${lease}..${head}`])
      .split('\n')
      .filter(Boolean)) {
      const merged = merge.split(' ').slice(2);
      if (mode !== 'merge' || !merged.every((parent) => ancestor(repo, parent, target)))
        refuse('UNVERIFIED_MERGE');
    }
  }
  if (ciFixScope) assertCIFixScope(repo, ciFixScope, head);
  try {
    git(repo, [
      'push',
      'origin',
      `${head}:refs/heads/${branch}`,
      `--force-with-lease=refs/heads/${branch}:${lease}`,
    ]);
  } catch (error) {
    if (error instanceof GitPushTimeoutError) throw error;
    throw new BranchMaintenanceRefusal('PUSH_REFUSED', error);
  }
  return head;
}
