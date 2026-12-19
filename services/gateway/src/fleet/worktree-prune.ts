// fleet/worktree-prune.ts — `fleet.worktrees.prune`: the operator removes dead linked worktrees
// on the gateway host. Nothing calls it automatically. Every guard is read before any removal and
// a guard that cannot be read refuses the whole call. Removal is `git worktree remove` without
// --force, so git itself still refuses a worktree with changes; branches are never deleted.
import { realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type {
  FleetWorktreePruneEntry,
  FleetWorktreesPruneParams,
  FleetWorktreesPruneResult,
} from '@farmslot/protocol';
import { collectDiskVolumes } from '@farmslot/protocol/node/disk-volumes';

import { GatewayMethodError } from '../core/method-error.js';
import { githubCli } from '../host-services/github-cli.js';
import {
  gitWorktreeList,
  gitWorktreeRemove,
  gitWorktreeStatus,
  liveProcessCwds,
} from '../host-services/worktree-ops.js';

import { loadFleetStatus } from './state.js';
import {
  type GitWorktreeEntry,
  parseWorktreePorcelain,
  worktreeKeepReason,
  type WorktreePruneGuards,
  worktreeRemoveReason,
} from './worktree-prune-plan.js';

async function prGuards(
  primary: string,
): Promise<Omit<WorktreePruneGuards, 'activeCwds' | 'slotPaths'>> {
  let prs;
  try {
    prs = await githubCli.checkoutPRBranchStates(primary);
  } catch (error) {
    throw new GatewayMethodError(
      'UNAVAILABLE',
      `Refusing to prune: cannot read pull requests for ${primary} (${(error as Error).message.split('\n')[0]}).`,
    );
  }
  const openPrBranches = new Set<string>();
  const finishedPrs = new Map<string, { number: number; state: 'MERGED' | 'CLOSED' }>();
  for (const pr of prs) {
    if (pr.state === 'OPEN') openPrBranches.add(pr.headRefName);
    // gh lists newest first: the newest finished pull request names the branch's outcome.
    else if (!finishedPrs.has(pr.headRefName))
      finishedPrs.set(pr.headRefName, { number: pr.number, state: pr.state });
  }
  return { openPrBranches, finishedPrs };
}

/**
 * Symlink-free path, as lsof reports process directories (macOS /var is /private/var).
 * Recovery: a path that no longer exists has no live process inside; it is compared as written.
 */
const canonicalPath = (target: string) => realpath(target).catch(() => target);

const freeBytes = async (dir: string) => (await collectDiskVolumes([dir]))[0]?.freeBytes;

export async function fleetWorktreesPrune(
  params: FleetWorktreesPruneParams = {},
): Promise<FleetWorktreesPruneResult> {
  if (
    (params.repo !== undefined && typeof params.repo !== 'string') ||
    (params.apply !== undefined && typeof params.apply !== 'boolean')
  )
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'fleet.worktrees.prune takes { repo?: string, apply?: boolean }',
    );
  const apply = params.apply === true;
  const start = path.resolve(params.repo?.trim() || process.cwd());
  const entries = await Promise.all(
    parseWorktreePorcelain(await gitWorktreeList(start)).map(async (entry) => ({
      ...entry,
      realPath: await canonicalPath(entry.path),
    })),
  );
  const primary = entries[0]!.path;
  // Pull requests first: when GitHub cannot answer, nothing else is read and nothing goes.
  const prs = await prGuards(primary);
  const [activeCwds, fleet] = await Promise.all([liveProcessCwds(), loadFleetStatus()]);
  const guards: WorktreePruneGuards = {
    ...prs,
    activeCwds,
    slotPaths: await Promise.all(
      fleet.slots.flatMap((slot) => (slot.repo ? [canonicalPath(path.resolve(slot.repo))] : [])),
    ),
  };
  const kept: FleetWorktreePruneEntry[] = [];
  const candidates: GitWorktreeEntry[] = [];
  entries.forEach((entry, index) => {
    const reason = worktreeKeepReason(entry, index, guards);
    if (reason)
      kept.push({ path: entry.path, ...(entry.branch ? { branch: entry.branch } : {}), reason });
    else candidates.push(entry);
  });
  const removed: FleetWorktreePruneEntry[] = [];
  const failed: FleetWorktreePruneEntry[] = [];
  const diskFreeBeforeBytes = await freeBytes(primary);
  // One status per candidate that passed every other guard. Tracked or untracked changes keep
  // it (git worktree remove refuses those too); ignored files such as build output go with it.
  for (const entry of candidates) {
    const status = await gitWorktreeStatus(entry.path);
    const keep =
      status.exitCode !== 0
        ? 'git status failed'
        : status.stdout.trim()
          ? 'uncommitted changes'
          : null;
    if (keep) {
      kept.push({ path: entry.path, branch: entry.branch, reason: keep });
      continue;
    }
    const removal = worktreeRemoveReason(entry, guards);
    if (!apply) {
      removed.push(removal);
      continue;
    }
    const result = await gitWorktreeRemove(primary, entry.path);
    if (result.exitCode === 0) removed.push(removal);
    else
      failed.push({
        ...removal,
        reason: `git refused: ${result.stderr.trim().split('\n')[0] || `exit ${result.exitCode}`}`,
      });
  }
  const diskFreeAfterBytes = apply ? await freeBytes(primary) : undefined;
  return {
    machine: os.hostname().replace(/\.local$/, ''),
    repo: primary,
    apply,
    removed,
    kept,
    failed,
    ...(diskFreeBeforeBytes !== undefined ? { diskFreeBeforeBytes } : {}),
    ...(diskFreeAfterBytes !== undefined ? { diskFreeAfterBytes } : {}),
  };
}
