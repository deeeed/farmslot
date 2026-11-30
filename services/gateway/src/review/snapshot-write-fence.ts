import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

import { NodeLinkFailure } from '@farmslot/protocol';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';

import { reconcileNodeLinkIntent } from '../fleet/node-link.js';
import { NodeExecUnconfirmedError } from '../fleet/node-rpc.js';

export interface SnapshotWriteFenceRecord {
  slotId: string;
  machine: string;
  artifactDir: string;
  key: string;
  commandId?: string;
  transport: 'node-link' | 'legacy-unconfirmed';
  createdAt: string;
  error: string;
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
    typeof record.error === 'string'
  );
}

async function syncDirectory(dirPath: string): Promise<void> {
  const dir = await open(dirPath, 'r');
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

export async function recordSnapshotWriteFence(record: SnapshotWriteFenceRecord): Promise<void> {
  const file = fenceFilePath(record.slotId, record.key);
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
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
    await reconcileNodeLinkIntent(parsed.machine, parsed.commandId);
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

/** Require any ambiguous snapshot write to this artifact path to settle before reusing it. */
export async function reconcileSnapshotWriteFence(slotId: string, key: string): Promise<void> {
  await withSlotSnapshotWriteFenceLock(slotId, () =>
    reconcileFenceFileUnlocked(fenceFilePath(slotId, key)),
  );
}

/** Require every ambiguous snapshot write on this slot to settle before replay or slot release. */
export async function reconcileSlotSnapshotWriteFences(slotId: string): Promise<void> {
  await withSlotSnapshotWriteFenceLock(slotId, async () => {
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
  });
}
