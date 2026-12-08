import { readFile, unlink } from 'node:fs/promises';

import { nodeLinkCommandDeadline, NodeLinkFailure } from '@farmslot/protocol';

import {
  buildIntentIndexEntry,
  INTENT_CAPACITY_LIMIT,
  INTENT_PRUNE_BATCH,
  INTENT_PRUNE_INTERVAL_MS,
  type IntentDirectoryIndex,
  type IntentIndexEntry,
  isIntent,
  type NodeLinkIntent,
  pruneSettledIntents,
  syncIntentIndexFromDisk,
} from './node-link-intent-store.js';

/** Target occupancy after capacity-pressure eviction of settled & released intents. */
const INTENT_CAPACITY_EVICTION_TARGET = Math.floor(INTENT_CAPACITY_LIMIT * 0.75);
/** Minimum interval between repeated uncertain-intent accumulation warnings per directory. */
const INTENT_DIAGNOSTIC_LOG_INTERVAL_MS = 5 * 60_000;

function isCapacityEvictableIntent(intent: NodeLinkIntent, now: number): boolean {
  if (nodeLinkCommandDeadline(intent.command.commandId) !== intent.command.expiresAt) {
    return false;
  }
  if (intent.observationReleasePending === true) {
    return false;
  }
  if (intent.receipt?.closeoutConfirmed === true) {
    return true;
  }
  // An expired, definitely-unsent intent cannot be admitted again (COMMAND_EXPIRED)
  // and has no uncertain execution outcome.
  return !intent.sent && intent.command.expiresAt <= now;
}

function isCapacityEvictableEntry(entry: IntentIndexEntry, now: number): boolean {
  if (entry.pruneAfter === null || entry.pruneAfter === undefined) {
    return false;
  }
  if (entry.observationReleasePending === true || entry.uncertain === true) {
    return false;
  }
  if (entry.settledReleased === true) {
    return true;
  }
  return entry.expiresAt !== undefined && entry.expiresAt <= now;
}

function hasUnparsedEntries(index: IntentDirectoryIndex, currentFile: string): boolean {
  for (const [file, entry] of index.entries) {
    if (file === currentFile) continue;
    if (entry.pruneAfter === undefined) return true;
  }
  return false;
}

function summarizeIntentIndex(
  index: IntentDirectoryIndex,
  now: number,
): {
  total: number;
  uncertain: number;
  pendingRelease: number;
  settledReleased: number;
  otherRetained: number;
  oldestUncertainExpiredAgeSec: number | null;
} {
  let uncertain = 0;
  let pendingRelease = 0;
  let settledReleased = 0;
  let oldestUncertainExpiresAt: number | undefined;
  for (const entry of index.entries.values()) {
    if (entry.uncertain) {
      uncertain += 1;
      if (
        entry.expiresAt !== undefined &&
        entry.expiresAt < now &&
        (oldestUncertainExpiresAt === undefined || entry.expiresAt < oldestUncertainExpiresAt)
      ) {
        oldestUncertainExpiresAt = entry.expiresAt;
      }
    } else if (entry.observationReleasePending) {
      pendingRelease += 1;
    } else if (entry.settledReleased) {
      settledReleased += 1;
    }
  }
  const total = index.entries.size;
  return {
    total,
    uncertain,
    pendingRelease,
    settledReleased,
    otherRetained: total - uncertain - pendingRelease - settledReleased,
    oldestUncertainExpiredAgeSec:
      oldestUncertainExpiresAt !== undefined
        ? Math.floor((now - oldestUncertainExpiresAt) / 1000)
        : null,
  };
}

async function evictSettledIntent(
  file: string,
  now: number,
  index: IntentDirectoryIndex,
  isPendingKey: (key: string) => boolean,
): Promise<boolean> {
  let raw: string;
  try {
    index.pruneReadCount += 1;
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      index.entries.delete(file);
      return false;
    }
    throw error;
  }
  const value: unknown = JSON.parse(raw);
  if (!isIntent(value))
    throw new NodeLinkFailure('INTENT_CORRUPT', 'Cannot prune an invalid intent.');
  const entry = buildIntentIndexEntry(value);
  if (
    !isCapacityEvictableIntent(value, now) ||
    (entry.pendingKey !== undefined && isPendingKey(entry.pendingKey))
  ) {
    index.entries.set(file, entry);
    return false;
  }
  try {
    await unlink(file);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      index.entries.delete(file);
      return false;
    }
    throw error;
  }
  index.entries.delete(file);
  index.evictedCount += 1;
  return true;
}

/**
 * Under capacity pressure, evict the oldest deadline-bearing intents that are already
 * closeout-confirmed and observation-released (or expired and definitely unsent) down to
 * `INTENT_CAPACITY_EVICTION_TARGET`. Uncertain outcomes (`sent && !closeoutConfirmed`),
 * pending-release intents (`observationReleasePending === true`), custom non-deadline keys,
 * and active in-flight invocations are never evicted.
 */
async function evictSettledIntentsForCapacity(
  machine: string,
  index: IntentDirectoryIndex,
  currentFile: string,
  isPendingKey: (key: string) => boolean,
): Promise<number> {
  const now = Date.now();
  const candidates: Array<{
    file: string;
    expired: boolean;
    settledAt: number;
    pruneAfter: number;
  }> = [];
  for (const [file, entry] of index.entries) {
    if (file === currentFile) continue;
    if (entry.pruneAfter === null || entry.pruneAfter === undefined) continue;
    if (!isCapacityEvictableEntry(entry, now)) continue;
    if (entry.pendingKey !== undefined && isPendingKey(entry.pendingKey)) continue;
    candidates.push({
      file,
      expired: entry.expiresAt !== undefined && entry.expiresAt <= now,
      settledAt: entry.settledAt ?? entry.pruneAfter,
      pruneAfter: entry.pruneAfter,
    });
  }
  if (candidates.length === 0) return 0;
  candidates.sort((a, b) => {
    if (a.expired !== b.expired) return a.expired ? -1 : 1;
    if (a.settledAt !== b.settledAt) return a.settledAt - b.settledAt;
    if (a.pruneAfter !== b.pruneAfter) return a.pruneAfter - b.pruneAfter;
    return a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
  });
  const targetSize = Math.min(INTENT_CAPACITY_EVICTION_TARGET, INTENT_CAPACITY_LIMIT - 1);
  let evicted = 0;
  let cursor = 0;
  while (index.entries.size > targetSize && cursor < candidates.length) {
    const needed = index.entries.size - targetSize;
    const batch = candidates.slice(cursor, cursor + Math.min(INTENT_PRUNE_BATCH, needed));
    cursor += batch.length;
    const results = await Promise.allSettled(
      batch.map((candidate) => evictSettledIntent(candidate.file, now, index, isPendingKey)),
    );
    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failed) throw failed.reason;
    for (const result of results) {
      if (result.status === 'fulfilled' && result.value) evicted += 1;
    }
  }
  if (evicted > 0) {
    const summary = summarizeIntentIndex(index, now);
    if (
      summary.uncertain >= Math.floor(INTENT_CAPACITY_LIMIT * 0.25) &&
      now - index.lastDiagnosticLogAt >= INTENT_DIAGNOSTIC_LOG_INTERVAL_MS
    ) {
      index.lastDiagnosticLogAt = now;
      console.warn(
        `[node-link] ${machine}: evicted ${evicted} settled intent(s) under capacity pressure ` +
          `(${summary.total}/${INTENT_CAPACITY_LIMIT} remaining; uncertain=${summary.uncertain}, ` +
          `pendingRelease=${summary.pendingRelease}, ` +
          `oldestUncertainExpiredAgeSec=${summary.oldestUncertainExpiredAgeSec ?? 'none'})`,
      );
    }
  }
  return evicted;
}

export async function ensureIntentCapacity(
  machine: string,
  directory: string,
  index: IntentDirectoryIndex,
  currentFile: string,
  isPendingKey: (key: string) => boolean,
): Promise<void> {
  if (index.entries.size < INTENT_CAPACITY_LIMIT) {
    await pruneSettledIntents(directory, currentFile, isPendingKey, false);
    return;
  }
  while (index.entries.size >= INTENT_CAPACITY_LIMIT) {
    if (index.capacityRelief) {
      const freed = await index.capacityRelief;
      if (!freed) return;
      continue;
    }
    const relief = (async (): Promise<boolean> => {
      const before = index.entries.size;
      await pruneSettledIntents(directory, currentFile, isPendingKey, true);
      if (index.entries.size >= INTENT_CAPACITY_LIMIT) {
        const added = await syncIntentIndexFromDisk(directory, index);
        if (
          index.entries.size >= INTENT_CAPACITY_LIMIT &&
          (added > 0 || hasUnparsedEntries(index, currentFile))
        ) {
          await pruneSettledIntents(directory, currentFile, isPendingKey, true);
        }
      }
      if (index.entries.size >= INTENT_CAPACITY_LIMIT) {
        await evictSettledIntentsForCapacity(machine, index, currentFile, isPendingKey);
      }
      return index.entries.size < before || index.entries.size < INTENT_CAPACITY_LIMIT;
    })();
    index.capacityRelief = relief;
    try {
      await relief;
    } finally {
      if (index.capacityRelief === relief) index.capacityRelief = undefined;
    }
    return;
  }
}

export function assertIntentCapacityAvailable(machine: string, index: IntentDirectoryIndex): void {
  if (index.entries.size < INTENT_CAPACITY_LIMIT) return;
  const now = Date.now();
  if (now - index.lastDiagnosticLogAt >= INTENT_PRUNE_INTERVAL_MS) {
    index.lastDiagnosticLogAt = now;
    const summary = summarizeIntentIndex(index, now);
    console.warn(
      `[node-link] ${machine}: gateway intent capacity reached ` +
        `(${summary.total}/${INTENT_CAPACITY_LIMIT}; uncertain=${summary.uncertain}, ` +
        `pendingRelease=${summary.pendingRelease}, settledReleased=${summary.settledReleased}, ` +
        `otherRetained=${summary.otherRetained}, ` +
        `oldestUncertainExpiredAgeSec=${summary.oldestUncertainExpiredAgeSec ?? 'none'})`,
    );
  }
  throw new NodeLinkFailure(
    'CAPACITY',
    'Gateway intent capacity reached; uncertain outcomes are retained.',
    { admitted: false },
  );
}
