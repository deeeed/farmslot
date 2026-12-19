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
  nestedGitCheckout,
} from '../host-services/worktree-ops.js';

import { loadFleetStatus } from './state.js';
import {
  type GitWorktreeEntry,
  parseWorktreePorcelain,
  prBranchGuards,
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
  return prBranchGuards(prs);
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
  // it (git worktree remove refuses those too); ignored files such as build output go with it,
  // so a git checkout nested under an ignored path keeps it as well.
  for (const entry of candidates) {
    const status = await gitWorktreeStatus(entry.path);
    const nested =
      status.exitCode === 0 && !status.stdout.trim() ? await nestedGitCheckout(entry.path) : null;
    // The process census is re-read right before each removal: one taken minutes earlier
    // misses a pane or session that moved in since.
    const busy =
      apply && !nested && status.exitCode === 0 && !status.stdout.trim()
        ? worktreeKeepReason(entry, 1, { ...guards, activeCwds: await liveProcessCwds() })
        : null;
    const keep =
      status.exitCode !== 0
        ? 'git status failed'
        : status.stdout.trim()
          ? 'uncommitted changes'
          : nested
            ? `nested git checkout ${path.relative(entry.path, nested) || nested}`
            : busy;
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
