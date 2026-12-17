import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  monitoredPRKey,
  type PRMonitor,
  type PRMonitorIncident,
  type PRRepairTier,
  type PRRepairWorkspaceSnapshot,
} from '@farmslot/protocol';

import { shellQuote } from '../core/tmux.js';
import { readLocalCommand } from '../host-services/read-command.js';

import {
  DEFAULT_REPAIR_IDLE_TTL_MS,
  evaluateLightRepairAdmission,
  type LightRepairAdmissionInput,
  type ResolvedPRRepairGuardrails,
} from './repair-plan.js';
import type { PRMonitorStoreData } from './store.js';

export const REPAIR_WORKSPACE_META_FILE = '.farmslot-repair-workspace.json';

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

export interface PushDetachedRepairHeadInput {
  checkoutPath: string;
  headBranch: string;
  expectedRemoteHeadSha?: string;
  remoteName?: string;
}

export interface SweepRepairWorktreesInput {
  rootDir: string;
  monitors: readonly PRMonitor[];
  now?: number;
  idleTtlMs?: number;
}

export interface SweepRepairWorktreesResult {
  prunedWorkspaceIds: string[];
  prunedMonitorIds: string[];
  reclaimedBytes: number;
  orphanCount: number;
}

async function runGit(repoOrCwd: string, args: string[]): Promise<string> {
  const command = [
    'git',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    '-C',
    repoOrCwd,
    ...args,
  ]
    .map(shellQuote)
    .join(' ');
  const result = await readLocalCommand(command, { cwd: repoOrCwd, timeout: 60_000 });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || result.stdout.trim() || `git ${args[0]} failed`);
  }
  return result.stdout.trim();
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
): Promise<Array<{ dir: string; meta: RepairWorkspaceMetadata | null; diskBytes: number }>> {
  if (!existsSync(rootDir)) return [];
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
        // Corrupt or incomplete metadata is treated as an orphan during sweep.
        meta = null;
      }
    }
    const diskBytes = await measureDirectoryBytes(dir);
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
    await runGit(input.repoPath, ['fetch', remoteName, input.headBranch]);
  }

  const targetRef = input.headSha || `${remoteName}/${input.headBranch}`;
  const workspaceId = randomUUID();
  const wrapperDir = path.join(input.rootDir, workspaceId);
  const checkoutPath = path.join(wrapperDir, 'source');
  await mkdir(wrapperDir, { recursive: true });

  try {
    await runGit(input.repoPath, ['worktree', 'add', '--detach', checkoutPath, targetRef]);
    const resolvedSha = await runGit(checkoutPath, ['rev-parse', 'HEAD']);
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

/**
 * Push a detached-HEAD repair commit to the PR's remote branch using `HEAD:refs/heads/<branch>`.
 * Verifies the expected remote head SHA before pushing so concurrent human pushes are never overwritten.
 */
export async function pushDetachedRepairHead(
  input: PushDetachedRepairHeadInput,
): Promise<{ pushedSha: string }> {
  const remoteName = input.remoteName ?? 'origin';
  if (input.expectedRemoteHeadSha) {
    const lsRemote = await runGit(input.checkoutPath, [
      'ls-remote',
      remoteName,
      `refs/heads/${input.headBranch}`,
    ]);
    const remoteSha = lsRemote.split(/\s+/)[0] ?? '';
    if (remoteSha && remoteSha !== input.expectedRemoteHeadSha) {
      throw new Error(
        `Remote branch ${input.headBranch} moved to ${remoteSha} (expected ${input.expectedRemoteHeadSha}); refusing to overwrite concurrent commits`,
      );
    }
  }
  const pushedSha = await runGit(input.checkoutPath, ['rev-parse', 'HEAD']);
  await runGit(input.checkoutPath, ['push', remoteName, `HEAD:refs/heads/${input.headBranch}`]);
  return { pushedSha };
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
        await runGit(repoPath, ['worktree', 'remove', '--force', params.checkoutPath]);
      } catch (removeError) {
        // Safe fallback: detached or unregistered worktree directory is deleted via rm() below.
        console.warn('[pr-repair-workspace] git worktree remove fell back to rm:', removeError);
      }
    }
    try {
      await runGit(repoPath, ['worktree', 'prune']);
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

/**
 * Deterministic lifecycle cleanup:
 * 1. Prunes workspaces whose monitor is merged, closed, stopped, or finished.
 * 2. Prunes idle workspaces past their idle TTL after a green repair.
 * 3. Sweeps orphan directories on gateway startup (missing monitor or corrupt metadata).
 */
export async function sweepRepairWorktrees(
  input: SweepRepairWorktreesInput,
): Promise<SweepRepairWorktreesResult> {
  const now = input.now ?? Date.now();
  const entries = await listRepairWorkspacesOnDisk(input.rootDir);
  const monitorById = new Map(input.monitors.map((monitor) => [monitor.id, monitor]));
  const prunedWorkspaceIds: string[] = [];
  const prunedMonitorIds: string[] = [];
  let reclaimedBytes = 0;
  let orphanCount = 0;

  for (const entry of entries) {
    const meta = entry.meta;
    if (!meta) {
      orphanCount += 1;
      reclaimedBytes += entry.diskBytes;
      await rm(entry.dir, { recursive: true, force: true });
      prunedWorkspaceIds.push(path.basename(entry.dir));
      continue;
    }
    const monitor = monitorById.get(meta.monitorId);
    const prTerminal =
      !monitor ||
      monitor.lifecycle === 'stopped' ||
      monitor.lifecycle === 'finished' ||
      monitor.observation?.state === 'merged' ||
      monitor.observation?.state === 'closed';
    const isOrphan =
      !monitor ||
      (monitor.repairWorkspace && monitor.repairWorkspace.workspaceId !== meta.workspaceId);
    const hasOpenRepair = Boolean(
      monitor?.repairs?.some(
        (repair) =>
          repair.state !== 'finished' &&
          repair.state !== 'cancelled' &&
          repair.workspaceId === meta.workspaceId,
      ),
    );
    const expiresAt =
      monitor?.repairWorkspace?.idleExpiresAt ??
      meta.idleExpiresAt ??
      new Date(
        Date.parse(meta.lastUsedAt) + (input.idleTtlMs ?? DEFAULT_REPAIR_IDLE_TTL_MS),
      ).toISOString();
    const idleExpired = !hasOpenRepair && now >= Date.parse(expiresAt);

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

function buildRepairHistoryMap(
  monitors: readonly PRMonitor[],
  historyKey: (monitor: PRMonitor, incident: PRMonitorIncident) => string,
) {
  const history = new Map<
    string,
    { runs: Set<string>; lastAttemptAt?: string; handledAt?: string }
  >();
  for (const monitor of monitors) {
    for (const incident of monitor.incidents) {
      const key = historyKey(monitor, incident);
      const entry = history.get(key) ?? { runs: new Set<string>() };
      for (const repair of monitor.repairs ?? [])
        if (repair.runId && repair.incidentIds.includes(incident.id)) entry.runs.add(repair.runId);
      if (
        incident.lastAttemptAt &&
        (!entry.lastAttemptAt || incident.lastAttemptAt > entry.lastAttemptAt)
      )
        entry.lastAttemptAt = incident.lastAttemptAt;
      if (incident.handledAt && (!entry.handledAt || incident.handledAt > entry.handledAt))
        entry.handledAt = incident.handledAt;
      history.set(key, entry);
    }
  }
  return history;
}

function applyHistoryToMonitor(
  monitor: PRMonitor,
  history: Map<string, { runs: Set<string>; lastAttemptAt?: string; handledAt?: string }>,
  historyKey: (monitor: PRMonitor, incident: PRMonitorIncident) => string,
): boolean {
  const manual = monitor.repairs?.some(
    (repair) =>
      repair.mode === 'manual' && repair.state !== 'finished' && repair.state !== 'cancelled',
  );
  let changed = false;
  for (const incident of monitor.incidents) {
    const entry = history.get(historyKey(monitor, incident));
    if (!entry) continue;
    if (entry.runs.size > incident.attemptCount) {
      incident.attemptCount = entry.runs.size;
      changed = true;
    }
    if (
      entry.lastAttemptAt &&
      (!incident.lastAttemptAt || incident.lastAttemptAt < entry.lastAttemptAt)
    ) {
      incident.lastAttemptAt = entry.lastAttemptAt;
      changed = true;
    }
    if (
      !manual &&
      !incident.handledAt &&
      entry.handledAt &&
      (incident.signal.kind === 'review' || incident.signal.kind === 'feedback')
    ) {
      incident.handledAt = entry.handledAt;
      incident.waitingReason = 'This feedback revision was handled by a prior authorized repair';
      changed = true;
    }
  }
  return changed;
}

/** Share execution deduplication, never credentials, report contents or another owner's run links. */
export function reconcileMonitorRepairHistory(
  data: PRMonitorStoreData,
  touch: (monitor: PRMonitor) => void,
): void {
  const parents = new Map<string, string>();
  const root = (key: string): string => {
    const parent = parents.get(key);
    if (!parent || parent === key) return key;
    const result = root(parent);
    parents.set(key, result);
    return result;
  };
  const incidentKey = (monitor: PRMonitor, id: string) =>
    `${monitoredPRKey(monitor.config.pr)}:${id}`;
  for (const monitor of data.monitors) {
    for (const incident of monitor.incidents) {
      if (!incident.repairChainId) continue;
      const member = root(incidentKey(monitor, incident.id));
      const chain = root(incidentKey(monitor, incident.repairChainId));
      if (member !== chain) parents.set(member, chain);
    }
  }
  const historyKey = (monitor: PRMonitor, incident: PRMonitorIncident) =>
    root(incidentKey(monitor, incident.id));
  const history = buildRepairHistoryMap(data.monitors, historyKey);
  for (const monitor of data.monitors) {
    if (applyHistoryToMonitor(monitor, history, historyKey)) touch(monitor);
  }
}
