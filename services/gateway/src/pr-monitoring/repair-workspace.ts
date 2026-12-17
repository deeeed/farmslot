import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type PRMonitor,
  type PRRepairTier,
  type PRRepairWorkspaceSnapshot,
  type Run,
} from '@farmslot/protocol';

import { shellQuote } from '../core/tmux.js';
import { readLocalCommand } from '../host-services/read-command.js';

import {
  type ActiveRepairOwnership,
  commitRepairWorkingTreeDiff,
  findActiveRepairOwnership,
  parseGitPushPorcelain,
  parseGitRemoteHostAndRepo,
  pushDetachedRepairHead,
  type PushDetachedRepairHeadInput,
  runRepairGit,
  verifyRepairPushRemote,
} from './repair-git.js';
import {
  DEFAULT_REPAIR_IDLE_TTL_MS,
  evaluateLightRepairAdmission,
  type LightRepairAdmissionInput,
  type ResolvedPRRepairGuardrails,
} from './repair-plan.js';

export {
  type ActiveRepairOwnership,
  commitRepairWorkingTreeDiff,
  findActiveRepairOwnership,
  parseGitPushPorcelain,
  parseGitRemoteHostAndRepo,
  pushDetachedRepairHead,
  type PushDetachedRepairHeadInput,
  verifyRepairPushRemote,
};

export const REPAIR_WORKSPACE_META_FILE = 'repair-workspace.meta.json';

export interface RepairWorkspaceMetadata {
  workspaceId: string;
  monitorId: string;
  machine: string;
  tier: Extract<PRRepairTier, 'tier-a' | 'tier-b'>;
  repoPath: string;
  checkoutPath: string;
  headBranch: string;
  headSha: string;
  createdAt: string;
  lastUsedAt: string;
  idleExpiresAt?: string;
}

export interface MaterializeRepairWorktreeInput {
  rootDir: string;
  repoPath: string;
  monitorId: string;
  machine: string;
  tier: Extract<PRRepairTier, 'tier-a' | 'tier-b'>;
  headBranch: string;
  headSha?: string;
  remoteName?: string;
  skipFetch?: boolean;
  now?: () => Date;
  admission?: Omit<
    LightRepairAdmissionInput,
    'machine' | 'tier' | 'retainedWorktreeCount' | 'retainedDiskBytes'
  >;
}

export interface MarkRepairWorktreeIdleInput {
  snapshot: PRRepairWorkspaceSnapshot;
  idleTtlMs?: number;
  now?: () => Date;
}

export interface SweepRepairWorktreesInput {
  rootDir: string;
  monitors: readonly PRMonitor[];
  runs?: readonly Run[];
  now?: number;
  idleTtlMs?: number;
}

export interface SweepRepairWorktreesResult {
  prunedWorkspaceIds: string[];
  prunedMonitorIds: string[];
  reclaimedBytes: number;
  orphanCount: number;
}

export async function measureDirectoryBytes(dirPath: string): Promise<number> {
  if (!existsSync(dirPath)) return 0;
  let total = 0;
  const entries = await readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      total += await measureDirectoryBytes(full);
    } else if (entry.isFile()) {
      const info = await lstat(full);
      total += info.size;
    }
  }
  return total;
}

export async function listRepairWorkspacesOnDisk(
  rootDir: string,
  options: { measureBytes?: boolean } = {},
): Promise<Array<{ dir: string; meta: RepairWorkspaceMetadata | null; diskBytes: number }>> {
  if (!existsSync(rootDir)) return [];
  const measure = options.measureBytes ?? true;
  const entries = await readdir(rootDir, { withFileTypes: true });
  const results: Array<{ dir: string; meta: RepairWorkspaceMetadata | null; diskBytes: number }> =
    [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(rootDir, entry.name);
    const metaPath = path.join(dir, REPAIR_WORKSPACE_META_FILE);
    let meta: RepairWorkspaceMetadata | null = null;
    if (existsSync(metaPath)) {
      try {
        meta = JSON.parse(await readFile(metaPath, 'utf8')) as RepairWorkspaceMetadata;
      } catch {
        meta = null;
      }
    }
    const diskBytes = measure ? await measureDirectoryBytes(dir) : 0;
    results.push({ dir, meta, diskBytes });
  }
  return results;
}

async function attachTierBDependencies(
  checkoutPath: string,
  guardrails: ResolvedPRRepairGuardrails,
): Promise<void> {
  const source = guardrails.tierBSharedCachePath;
  if (!source || !existsSync(source)) return;
  const target = path.join(checkoutPath, 'node_modules');
  if (existsSync(target)) return;
  if (process.platform === 'darwin') {
    const cloned = await readLocalCommand(
      ['cp', '-c', '-R', source, target].map(shellQuote).join(' '),
      {
        cwd: path.dirname(target),
        timeout: 60_000,
      },
    );
    if (cloned.exitCode === 0) return;
  }
  await symlink(source, target, 'dir');
}

/**
 * Lazily materialize a detached-HEAD git worktree sharing the project/slot git object store.
 * Because `--detach` is always used, `git worktree add` never collides with a heavy slot
 * holding the local `<headBranch>` ref.
 */
export async function materializeRepairWorktree(
  input: MaterializeRepairWorktreeInput,
): Promise<PRRepairWorkspaceSnapshot> {
  const existing = await listRepairWorkspacesOnDisk(input.rootDir);
  const retainedWorktreeCount = existing.length;
  const retainedDiskBytes = existing.reduce((sum, item) => sum + item.diskBytes, 0);

  let guardrails: ResolvedPRRepairGuardrails | undefined;
  if (input.admission) {
    const verdict = evaluateLightRepairAdmission({
      ...input.admission,
      machine: input.machine,
      tier: input.tier,
      retainedWorktreeCount,
      retainedDiskBytes,
    });
    if (!verdict.allowed) {
      throw new Error(`${verdict.code}: ${verdict.reason}`);
    }
    guardrails = verdict.guardrails;
  }

  const remoteName = input.remoteName ?? 'origin';
  if (!input.skipFetch) {
    await runRepairGit(input.repoPath, ['fetch', remoteName, input.headBranch]);
  }

  const targetRef = input.headSha || `${remoteName}/${input.headBranch}`;
  const workspaceId = randomUUID();
  const wrapperDir = path.join(input.rootDir, workspaceId);
  const checkoutPath = path.join(wrapperDir, 'source');
  await mkdir(wrapperDir, { recursive: true });

  try {
    await runRepairGit(input.repoPath, ['worktree', 'add', '--detach', checkoutPath, targetRef]);
    const resolvedSha = await runRepairGit(checkoutPath, ['rev-parse', 'HEAD']);
    if (input.tier === 'tier-b' && guardrails) {
      await attachTierBDependencies(checkoutPath, guardrails);
    }
    const diskBytes = await measureDirectoryBytes(wrapperDir);
    if (guardrails && retainedDiskBytes + diskBytes > guardrails.maxDiskBudgetBytes) {
      throw new Error(
        `DISK_BUDGET_CAP: Materialized repair worktree exceeded disk budget (${retainedDiskBytes + diskBytes} > ${guardrails.maxDiskBudgetBytes} bytes)`,
      );
    }
    const nowDate = input.now ? input.now() : new Date();
    const nowIso = nowDate.toISOString();
    const idleTtlMs = guardrails?.idleTtlMs ?? DEFAULT_REPAIR_IDLE_TTL_MS;
    const meta: RepairWorkspaceMetadata = {
      workspaceId,
      monitorId: input.monitorId,
      machine: input.machine,
      tier: input.tier,
      repoPath: input.repoPath,
      checkoutPath,
      headBranch: input.headBranch,
      headSha: resolvedSha,
      createdAt: nowIso,
      lastUsedAt: nowIso,
      idleExpiresAt: new Date(nowDate.getTime() + idleTtlMs).toISOString(),
    };
    await writeFile(
      path.join(wrapperDir, REPAIR_WORKSPACE_META_FILE),
      JSON.stringify(meta, null, 2),
      'utf8',
    );
    return {
      workspaceId,
      machine: input.machine,
      tier: input.tier,
      checkoutPath,
      headSha: resolvedSha,
      headBranch: input.headBranch,
      state: 'active',
      diskBytes,
      createdAt: nowIso,
      lastUsedAt: nowIso,
      idleExpiresAt: meta.idleExpiresAt,
    };
  } catch (error) {
    try {
      await pruneRepairWorktree({ repoPath: input.repoPath, checkoutPath, wrapperDir });
    } catch (cleanupError) {
      // Partial worktree cleanup failed; log cleanup diagnostic while rethrowing the root error.
      console.warn('[pr-repair-workspace] cleanup after failed materialization:', cleanupError);
    }
    throw error;
  }
}

/** Refresh disk usage and idle TTL after a repair run finishes or fails. */
export async function markRepairWorktreeIdle(
  input: MarkRepairWorktreeIdleInput,
): Promise<PRRepairWorkspaceSnapshot> {
  const wrapperDir = path.dirname(input.snapshot.checkoutPath);
  const diskBytes = await measureDirectoryBytes(wrapperDir);
  let headSha = input.snapshot.headSha;
  if (existsSync(input.snapshot.checkoutPath)) {
    try {
      headSha = await runRepairGit(input.snapshot.checkoutPath, ['rev-parse', 'HEAD']);
    } catch (headError) {
      // Retain last known headSha if the worktree checkout was interrupted before git initialized.
      console.warn('[pr-repair-workspace] rev-parse HEAD warning during idle settle:', headError);
    }
  }
  const nowDate = input.now ? input.now() : new Date();
  const lastUsedAt = nowDate.toISOString();
  const idleExpiresAt = new Date(
    nowDate.getTime() + (input.idleTtlMs ?? DEFAULT_REPAIR_IDLE_TTL_MS),
  ).toISOString();
  const metaPath = path.join(wrapperDir, REPAIR_WORKSPACE_META_FILE);
  if (existsSync(metaPath)) {
    try {
      const existing = JSON.parse(await readFile(metaPath, 'utf8')) as RepairWorkspaceMetadata;
      const updatedMeta: RepairWorkspaceMetadata = {
        ...existing,
        headSha,
        lastUsedAt,
        idleExpiresAt,
      };
      await writeFile(metaPath, JSON.stringify(updatedMeta, null, 2), 'utf8');
    } catch (metaError) {
      // Corrupt metadata is left for deterministic sweep recovery.
      console.warn('[pr-repair-workspace] metadata update warning during idle settle:', metaError);
    }
  }
  return {
    ...input.snapshot,
    headSha,
    state: 'idle',
    diskBytes,
    lastUsedAt,
    idleExpiresAt,
  };
}

export async function pruneRepairWorktree(params: {
  repoPath?: string;
  checkoutPath: string;
  wrapperDir?: string;
}): Promise<{ pruned: boolean; reclaimedBytes: number }> {
  const wrapperDir = params.wrapperDir ?? path.dirname(params.checkoutPath);
  const metaPath = path.join(wrapperDir, REPAIR_WORKSPACE_META_FILE);
  let repoPath = params.repoPath;
  if (!repoPath && existsSync(metaPath)) {
    try {
      const meta = JSON.parse(await readFile(metaPath, 'utf8')) as RepairWorkspaceMetadata;
      repoPath = meta.repoPath;
    } catch (metaError) {
      // Corrupt metadata is safe to ignore here because the orphan directory is deleted below.
      console.warn('[pr-repair-workspace] unreadable metadata during prune:', metaError);
    }
  }
  const existed = existsSync(wrapperDir) || existsSync(params.checkoutPath);
  const reclaimedBytes = existed ? await measureDirectoryBytes(wrapperDir) : 0;

  if (repoPath && existsSync(repoPath)) {
    if (existsSync(params.checkoutPath)) {
      try {
        await runRepairGit(repoPath, ['worktree', 'remove', '--force', params.checkoutPath]);
      } catch (removeError) {
        // Safe fallback: detached or unregistered worktree directory is deleted via rm() below.
        console.warn('[pr-repair-workspace] git worktree remove fell back to rm:', removeError);
      }
    }
    try {
      await runRepairGit(repoPath, ['worktree', 'prune']);
    } catch (pruneError) {
      // Safe fallback: stale git admin entry will be pruned on next repo worktree command.
      console.warn('[pr-repair-workspace] git worktree prune warning:', pruneError);
    }
  }
  if (existsSync(wrapperDir)) {
    await rm(wrapperDir, { recursive: true, force: true });
  }
  return { pruned: existed, reclaimedBytes };
}

export async function sweepRepairWorktrees(
  input: SweepRepairWorktreesInput,
): Promise<SweepRepairWorktreesResult> {
  const now = input.now ?? Date.now();
  const entries = await listRepairWorkspacesOnDisk(input.rootDir, { measureBytes: false });
  const monitorById = new Map(input.monitors.map((monitor) => [monitor.id, monitor]));
  const runs = input.runs ?? [];
  const prunedWorkspaceIds: string[] = [];
  const prunedMonitorIds: string[] = [];
  let reclaimedBytes = 0;
  let orphanCount = 0;

  for (const entry of entries) {
    const meta = entry.meta;
    if (!meta) {
      orphanCount += 1;
      reclaimedBytes += await measureDirectoryBytes(entry.dir);
      await rm(entry.dir, { recursive: true, force: true });
      prunedWorkspaceIds.push(path.basename(entry.dir));
      continue;
    }
    const monitor = monitorById.get(meta.monitorId);
    if (monitor && findActiveRepairOwnership(monitor, runs, meta.workspaceId).blocked) continue;
    const prTerminal =
      !monitor ||
      monitor.lifecycle === 'stopped' ||
      monitor.lifecycle === 'finished' ||
      monitor.observation?.state === 'merged' ||
      monitor.observation?.state === 'closed';
    const isOrphan =
      !monitor ||
      (monitor.repairWorkspace && monitor.repairWorkspace.workspaceId !== meta.workspaceId);
    const expiresAt =
      monitor?.repairWorkspace?.idleExpiresAt ??
      meta.idleExpiresAt ??
      new Date(
        Date.parse(meta.lastUsedAt) + (input.idleTtlMs ?? DEFAULT_REPAIR_IDLE_TTL_MS),
      ).toISOString();
    const idleExpired = now >= Date.parse(expiresAt);

    if (prTerminal || isOrphan || idleExpired) {
      if (isOrphan) orphanCount += 1;
      const result = await pruneRepairWorktree({
        repoPath: meta.repoPath,
        checkoutPath: meta.checkoutPath,
        wrapperDir: entry.dir,
      });
      reclaimedBytes += result.reclaimedBytes;
      prunedWorkspaceIds.push(meta.workspaceId);
      if (monitor) prunedMonitorIds.push(monitor.id);
    }
  }

  return { prunedWorkspaceIds, prunedMonitorIds, reclaimedBytes, orphanCount };
}
