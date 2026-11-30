import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

import { WebSocket } from 'ws';

import { NodeLinkFailure } from '@farmslot/protocol';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';

import { getNode } from '../fleet/machine-registry.js';
import { reconcileNodeLinkIntent } from '../fleet/node-link.js';
import { nodeExecArgv, NodeExecUnconfirmedError } from '../fleet/node-rpc.js';

export interface SnapshotWriteFenceRecord {
  slotId: string;
  machine: string;
  artifactDir: string;
  key: string;
  commandId?: string;
  transport: 'node-link' | 'legacy-unconfirmed';
  createdAt: string;
  error: string;
  nodePid?: number;
  writeKind?: 'fs' | 'exec';
  writeId?: string;
  remoteRepo?: string;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

// Serialize fence publication, write dispatch, and reconciliation per slot so a concurrent
// release or replay cannot inspect a newly recorded fence before invokeNodeLink writes its
// intent file and mistakenly delete a live writer's fence.
const slotFenceLocks = new Map<string, Promise<void>>();

export async function withSlotSnapshotWriteFenceLock<T>(
  slotId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = slotFenceLocks.get(slotId) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  slotFenceLocks.set(slotId, settled);
  try {
    return await run;
  } finally {
    if (slotFenceLocks.get(slotId) === settled) {
      slotFenceLocks.delete(slotId);
    }
  }
}

export function snapshotWriteFenceKey(
  remoteRepo: string,
  taskDir: string,
  artifactDir: string,
): string {
  return JSON.stringify([remoteRepo, taskDir, artifactDir]);
}

function slotFenceDir(slotId: string): string {
  return path.join(farmslotHome(), 'review-snapshot-write-fences', encodeURIComponent(slotId));
}

function fenceFilePath(slotId: string, key: string): string {
  return path.join(slotFenceDir(slotId), `${sha256(key)}.json`);
}

function isSnapshotWriteFenceRecord(value: unknown): value is SnapshotWriteFenceRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.slotId === 'string' &&
    typeof record.machine === 'string' &&
    typeof record.artifactDir === 'string' &&
    typeof record.key === 'string' &&
    (record.commandId === undefined || typeof record.commandId === 'string') &&
    (record.transport === 'node-link' || record.transport === 'legacy-unconfirmed') &&
    typeof record.createdAt === 'string' &&
    typeof record.error === 'string' &&
    (record.nodePid === undefined || typeof record.nodePid === 'number') &&
    (record.writeKind === undefined || record.writeKind === 'fs' || record.writeKind === 'exec') &&
    (record.writeId === undefined || typeof record.writeId === 'string') &&
    (record.remoteRepo === undefined || typeof record.remoteRepo === 'string')
  );
}

/**
 * When a legacy remote snapshot write failed with an in-process owed closeout promise on
 * the original socket, clear the persisted fence automatically once that late reply lands.
 */
export function trackLegacySnapshotCloseout(
  slotId: string,
  key: string,
  expectedCreatedAt: string,
  closeout: Promise<void>,
): void {
  void closeout.then(
    () =>
      withSlotSnapshotWriteFenceLock(slotId, async () => {
        const file = fenceFilePath(slotId, key);
        try {
          const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
          if (isSnapshotWriteFenceRecord(parsed) && parsed.createdAt === expectedCreatedAt) {
            await unlink(file);
            await syncDirectory(path.dirname(file));
          }
        } catch {
          // Fence already cleared or replaced; ignore.
        }
      }).catch(() => undefined),
    () => undefined,
  );
}

async function tryConfirmLegacyFenceCloseout(parsed: SnapshotWriteFenceRecord): Promise<boolean> {
  const liveNode = getNode(parsed.machine);
  if (!liveNode || liveNode.ws.readyState !== WebSocket.OPEN) return false;
  // In-process fs.writeFiles / fs.writeChunk handlers are pinned to a single daemon connection
  // (requireSameConnection: true). Require BOTH a replacement daemon PID AND ps proof that
  // the original daemon PID actually exited (a silent daemon whose socket was closed may still
  // be executing an in-flight handler).
  if (
    parsed.writeKind === 'fs' &&
    parsed.nodePid !== undefined &&
    liveNode.pid !== parsed.nodePid
  ) {
    try {
      const result = await nodeExecArgv(
        parsed.machine,
        ['ps', '-eo', 'pid='],
        parsed.remoteRepo ?? '.',
        { timeout: 5_000, noRetry: true },
      );
      if (
        result.exitCode === 0 &&
        !result.stdout.split(/\s+/u).some((token) => token.trim() === String(parsed.nodePid))
      ) {
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }
  if (parsed.writeKind === 'exec' && parsed.writeId) {
    try {
      const result = await nodeExecArgv(
        parsed.machine,
        ['ps', '-eo', 'args='],
        parsed.remoteRepo ?? '.',
        { timeout: 5_000, noRetry: true },
      );
      if (
        result.exitCode === 0 &&
        !result.stdout.includes(`farmslot-snap-write=${parsed.writeId}`)
      ) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

async function syncDirectory(dirPath: string): Promise<void> {
  const dir = await open(dirPath, 'r');
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

async function ensureDurableDirectory(dirPath: string): Promise<void> {
  const created: string[] = [];
  let cursor = path.resolve(dirPath);
  const missing: string[] = [];
  for (;;) {
    try {
      const dir = await open(cursor, 'r');
      await dir.close();
      break;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw error;
      }
      missing.push(cursor);
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }
  for (let i = missing.length - 1; i >= 0; i -= 1) {
    const target = missing[i]!;
    await mkdir(target, { recursive: true, mode: 0o700 });
    created.push(target);
  }
  for (const dir of created) {
    await syncDirectory(dir);
    const parent = path.dirname(dir);
    if (parent !== dir) {
      await syncDirectory(parent);
    }
  }
}

export async function recordSnapshotWriteFence(record: SnapshotWriteFenceRecord): Promise<void> {
  const file = fenceFilePath(record.slotId, record.key);
  const dir = path.dirname(file);
  await ensureDurableDirectory(dir);
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(record));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, file);
  await syncDirectory(dir);
}

export async function clearSnapshotWriteFence(slotId: string, key: string): Promise<void> {
  const file = fenceFilePath(slotId, key);
  try {
    await unlink(file);
    await syncDirectory(path.dirname(file));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error;
    }
  }
}

async function reconcileFenceFileUnlocked(file: string): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw new NodeLinkFailure(
      'INTENT_CORRUPT',
      'Review snapshot write fence is unreadable and requires reconciliation.',
    );
  }
  if (!isSnapshotWriteFenceRecord(parsed)) {
    throw new NodeLinkFailure(
      'INTENT_CORRUPT',
      'Review snapshot write fence is invalid and requires reconciliation.',
    );
  }
  if (parsed.transport === 'node-link' && parsed.commandId) {
    await reconcileNodeLinkIntent(parsed.machine, parsed.commandId, {
      confirmAbsentViaRelease: true,
      allowReleasedFileOutcomeUnknown: true,
    });
    try {
      await unlink(file);
      await syncDirectory(path.dirname(file));
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw error;
      }
    }
    return;
  }
  if (await tryConfirmLegacyFenceCloseout(parsed)) {
    try {
      await unlink(file);
      await syncDirectory(path.dirname(file));
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw error;
      }
    }
    return;
  }
  throw new NodeExecUnconfirmedError(
    parsed.machine,
    parsed.commandId ?? 'snapshot-write',
    'timeout',
    undefined,
    undefined,
    new Error(
      `Review snapshot write to ${parsed.artifactDir} on slot ${parsed.slotId} has an unconfirmed remote writer (${parsed.error}); confirm closeout before reusing the artifact path or releasing the slot.`,
    ),
  );
}

/** Caller already holds `withSlotSnapshotWriteFenceLock(slotId, ...)`. */
export async function reconcileSnapshotWriteFenceUnlocked(
  slotId: string,
  key: string,
): Promise<void> {
  await reconcileFenceFileUnlocked(fenceFilePath(slotId, key));
}

/** Caller already holds `withSlotSnapshotWriteFenceLock(slotId, ...)`. */
export async function reconcileSlotSnapshotWriteFencesUnlocked(slotId: string): Promise<void> {
  const dir = slotFenceDir(slotId);
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    if (!/^[a-f0-9]{64}\.json$/.test(entry)) continue;
    await reconcileFenceFileUnlocked(path.join(dir, entry));
  }
}

/** Require any ambiguous snapshot write to this artifact path to settle before reusing it. */
export async function reconcileSnapshotWriteFence(slotId: string, key: string): Promise<void> {
  await withSlotSnapshotWriteFenceLock(slotId, () =>
    reconcileFenceFileUnlocked(fenceFilePath(slotId, key)),
  );
}

/** Require every ambiguous snapshot write on this slot to settle before replay or slot release. */
export async function reconcileSlotSnapshotWriteFences(slotId: string): Promise<void> {
  await withSlotSnapshotWriteFenceLock(slotId, () =>
    reconcileSlotSnapshotWriteFencesUnlocked(slotId),
  );
}
