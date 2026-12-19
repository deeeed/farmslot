// fleet/worktree-prune-plan.ts — which linked worktrees `fleet.worktrees.prune` may remove.
// Pure: the RPC gathers every guard first and fails closed when one cannot be read.
import path from 'node:path';

import type { FleetWorktreePruneEntry } from '@farmslot/protocol';

import type { CheckoutPRBranchState } from '../host-services/github-cli.js';

export interface GitWorktreeEntry {
  path: string;
  branch?: string;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
  /** Symlink-free path, compared with process directories and slot paths. */
  realPath?: string;
}

/** `git worktree list --porcelain`; the first entry is the primary checkout. */
export function parseWorktreePorcelain(output: string): GitWorktreeEntry[] {
  const entries: GitWorktreeEntry[] = [];
  let current: GitWorktreeEntry | undefined;
  for (const line of output.split('\n')) {
    const [key, ...rest] = line.split(' ');
    const value = rest.join(' ');
    if (key === 'worktree') {
      current = {
        path: value,
        bare: false,
        detached: false,
        locked: false,
        prunable: false,
      };
      entries.push(current);
    } else if (!current) continue;
    else if (key === 'branch') current.branch = value.replace(/^refs\/heads\//, '');
    else if (key === 'bare') current.bare = true;
    else if (key === 'detached') current.detached = true;
    else if (key === 'locked') current.locked = true;
    else if (key === 'prunable') current.prunable = true;
  }
  return entries;
}

export interface WorktreePruneGuards {
  /** Branch → pull request numbers, by state. */
  openPrBranches: ReadonlySet<string>;
  finishedPrs: ReadonlyMap<string, { number: number; state: 'MERGED' | 'CLOSED' }>;
  /** Working directories of live processes (tmux pane shells, sessions, editors). */
  activeCwds: readonly string[];
  /** Farm slot checkouts on this host. */
  slotPaths: readonly string[];
}

const inside = (child: string, parent: string) => {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

/** Why a worktree must stay before its working tree is even looked at; null when it may go. */
export function worktreeKeepReason(
  entry: GitWorktreeEntry,
  index: number,
  guards: WorktreePruneGuards,
): string | null {
  if (index === 0 || entry.bare) return 'primary checkout';
  if (entry.locked) return 'locked';
  if (entry.prunable) return 'directory missing (git worktree prune clears it)';
  if (!entry.branch || entry.detached) return 'detached HEAD';
  const where = entry.realPath ?? entry.path;
  if (guards.slotPaths.some((slot) => inside(slot, where) || inside(where, slot)))
    return 'farm slot checkout';
  if (guards.activeCwds.some((cwd) => inside(cwd, where))) return 'a live process works inside it';
  if (guards.openPrBranches.has(entry.branch)) return 'open pull request';
  const finished = guards.finishedPrs.get(entry.branch);
  if (!finished) return 'no merged or closed pull request among the newest listed';
  return null;
}

/** Removal reason for a worktree that passed {@link worktreeKeepReason}. */
export function worktreeRemoveReason(
  entry: GitWorktreeEntry,
  guards: WorktreePruneGuards,
): FleetWorktreePruneEntry {
  const pr = guards.finishedPrs.get(entry.branch!)!;
  return {
    path: entry.path,
    branch: entry.branch,
    reason: `PR #${pr.number} ${pr.state.toLowerCase()}`,
  };
}

/** Branch guards from `gh pr list --state all`, newest first. */
export function prBranchGuards(
  prs: readonly CheckoutPRBranchState[],
): Pick<WorktreePruneGuards, 'openPrBranches' | 'finishedPrs'> {
  const openPrBranches = new Set<string>();
  const finishedPrs = new Map<string, { number: number; state: 'MERGED' | 'CLOSED' }>();
  for (const pr of prs) {
    // A fork's open pull request still protects a same-named branch; a fork's finished one
    // never marks a local branch removable.
    if (pr.state === 'OPEN') openPrBranches.add(pr.headRefName);
    // The newest finished pull request names the branch's outcome.
    else if (!pr.isCrossRepository && !finishedPrs.has(pr.headRefName))
      finishedPrs.set(pr.headRefName, { number: pr.number, state: pr.state });
  }
  return { openPrBranches, finishedPrs };
}
