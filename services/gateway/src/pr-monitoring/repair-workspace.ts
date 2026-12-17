import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type PRMonitor,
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

export interface PushDetachedRepairHeadInput {
  checkoutPath: string;
  headBranch: string;
  expectedRemoteHeadSha?: string;
  remoteName?: string;
  env?: Record<string, string>;
  credentialToken?: string;
}

export interface MarkRepairWorktreeIdleInput {
  snapshot: PRRepairWorkspaceSnapshot;
  idleTtlMs?: number;
  now?: () => Date;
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

async function runGit(
  repoOrCwd: string,
  args: string[],
  options: { env?: Record<string, string>; credentialToken?: string } = {},
): Promise<string> {
  const credentialArgs = options.credentialToken
    ? [
        '-c',
        'credential.helper=',
        '-c',
        'credential.helper=!f() { test "$1" = get && printf "username=x-access-token\\npassword=%s\\n" "$FARMSLOT_GIT_TOKEN"; }; f',
      ]
    : [];
  const command = [
    'git',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    ...credentialArgs,
    '-C',
    repoOrCwd,
    ...args,
  ]
    .map(shellQuote)
    .join(' ');
  const env =
    options.env || options.credentialToken
      ? {
          ...(options.env ?? {}),
          GIT_TERMINAL_PROMPT: '0',
          ...(options.credentialToken ? { FARMSLOT_GIT_TOKEN: options.credentialToken } : {}),
        }
      : undefined;
  const result = await readLocalCommand(command, {
    cwd: repoOrCwd,
    timeout: 60_000,
    ...(env ? { env } : {}),
  });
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
 * Uses atomic `--force-with-lease=refs/heads/<branch>:<expectedRemoteHeadSha>` whenever an
 * expected remote head SHA is supplied so concurrent human pushes are never overwritten.
 */
export async function pushDetachedRepairHead(
  input: PushDetachedRepairHeadInput,
): Promise<{ pushedSha: string }> {
  const remoteName = input.remoteName ?? 'origin';
  const pushedSha = await runGit(input.checkoutPath, ['rev-parse', 'HEAD']);
  const pushArgs = ['push', remoteName, `HEAD:refs/heads/${input.headBranch}`];
  if (input.expectedRemoteHeadSha) {
    pushArgs.push(
      `--force-with-lease=refs/heads/${input.headBranch}:${input.expectedRemoteHeadSha}`,
    );
  }
  try {
    await runGit(input.checkoutPath, pushArgs, {
      env: input.env,
      credentialToken: input.credentialToken,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (input.expectedRemoteHeadSha && /stale info|rejected|fetch first/i.test(message)) {
      throw new Error(
        `Remote branch ${input.headBranch} moved from expected ${input.expectedRemoteHeadSha}; refusing to overwrite concurrent commits (${message})`,
        { cause: error },
      );
    }
    throw error;
  }
  return { pushedSha };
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
      headSha = await runGit(input.snapshot.checkoutPath, ['rev-parse', 'HEAD']);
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
