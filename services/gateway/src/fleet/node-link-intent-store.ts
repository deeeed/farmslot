import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

import {
  isNodeLinkCommand,
  isNodeLinkGrant,
  isNodeLinkReceipt,
  NODE_LINK_RECEIPT_RETENTION_MS,
  type NodeLinkCommand,
  nodeLinkCommandDeadline,
  NodeLinkFailure,
  type NodeLinkGrant,
  type NodeLinkReceipt,
  type NodeLinkTarget,
} from '@farmslot/protocol';
import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';

export interface NodeLinkIntent {
  command: NodeLinkCommand;
  grant: NodeLinkGrant;
  sent: boolean;
  receipt?: NodeLinkReceipt;
  observationReleasePending?: boolean;
}

const INTENT_FILE_PATTERN = /^[a-f0-9]{64}\.json$/;
export const INTENT_CAPACITY_LIMIT = 4096;
export const INTENT_PRUNE_INTERVAL_MS = 30_000;
/** Intents read and pruned at once; a full directory holds 4096. */
export const INTENT_PRUNE_BATCH = 32;

export interface IntentIndexEntry {
  /**
   * Earliest timestamp (`ms`) after which this intent is eligible for routine retention
   * pruning (`now > pruneAfter`), `null` while ineligible (sent without confirmed closeout or
   * non-deadline expiry), or `undefined` when seeded from disk on cold start and not
   * yet parsed in this process.
   */
  pruneAfter?: number | null;
  /**
   * True when the intent has a matching deadline-bearing key (`nl1:<expiresAt>:<nonce>`),
   * confirmed closeout (`receipt.closeoutConfirmed === true`), and no pending observation
   * release (`observationReleasePending !== true`). Eligible for early eviction under
   * capacity pressure before `pruneAfter`.
   */
  settledReleased?: boolean;
  /** Command admission deadline (`command.expiresAt`), used to prioritize expired intents first. */
  expiresAt?: number;
  /** Settlement timestamp (`receipt.settledAt ?? command.expiresAt`), used to evict oldest first. */
  settledAt?: number;
  /** True when `sent && !receipt?.closeoutConfirmed` (never evicted). */
  uncertain?: boolean;
  /** True when `observationReleasePending === true` (never evicted). */
  observationReleasePending?: boolean;
  /** In-memory invocation key used to skip active `pendingInvocations` during eviction. */
  pendingKey?: string;
}

export interface IntentDirectoryIndex {
  entries: Map<string, IntentIndexEntry>;
  lastPruneAt: number;
  lastDiagnosticLogAt: number;
  capacityRelief?: Promise<boolean>;
  readdirCount: number;
  pruneReadCount: number;
  evictedCount: number;
}

const intentIndexes = new Map<string, IntentDirectoryIndex>();
const intentIndexInit = new Map<string, Promise<IntentDirectoryIndex>>();
const pendingIntentIndexUpdates = new Map<string, Map<string, IntentIndexEntry>>();

export const nodeLinkInvocationKey = (invocation: {
  target: Pick<NodeLinkTarget, 'nodeId'>;
  commandId: string;
}): string => JSON.stringify([farmslotHome(), invocation.target.nodeId, invocation.commandId]);

export function isIntent(value: unknown): value is NodeLinkIntent {
  return (
    !!value &&
    typeof value === 'object' &&
    'command' in value &&
    isNodeLinkCommand(value.command) &&
    'grant' in value &&
    isNodeLinkGrant(value.grant) &&
    'sent' in value &&
    typeof value.sent === 'boolean' &&
    (!('receipt' in value) || value.receipt === undefined || isNodeLinkReceipt(value.receipt))
  );
}

/**
 * Derive in-memory pruning and capacity-eviction metadata for an intent.
 * Invariant: every in-process mutation to an intent file persists through `writeIntent`,
 * which calls `recordIntentInIndex`, so `pruneAfter: null` entries always transition to a
 * finite deadline once closeout confirms or the command is released.
 */
export function buildIntentIndexEntry(intent: NodeLinkIntent): IntentIndexEntry {
  const receipt = intent.receipt;
  const deadlineBearing =
    nodeLinkCommandDeadline(intent.command.commandId) === intent.command.expiresAt;
  const uncertain = intent.sent && !receipt?.closeoutConfirmed;
  const observationReleasePending = intent.observationReleasePending === true;
  const pruneAfter =
    !deadlineBearing || uncertain
      ? null
      : Math.max(intent.command.expiresAt, receipt?.settledAt ?? intent.command.expiresAt) +
        NODE_LINK_RECEIPT_RETENTION_MS;
  const settledReleased =
    deadlineBearing && receipt?.closeoutConfirmed === true && !observationReleasePending;
  return {
    pruneAfter,
    settledReleased,
    expiresAt: intent.command.expiresAt,
    settledAt: receipt?.settledAt ?? intent.command.expiresAt,
    uncertain,
    observationReleasePending,
    pendingKey: nodeLinkInvocationKey({
      commandId: intent.command.commandId,
      target: intent.command.target,
    }),
  };
}

function recordIntentInIndex(file: string, intent: NodeLinkIntent): void {
  const directory = path.dirname(file);
  const entry = buildIntentIndexEntry(intent);
  const index = intentIndexes.get(directory);
  if (index) {
    index.entries.set(file, entry);
    return;
  }
  // If cold-start readdir is currently in flight for this directory, buffer the update
  // so it is merged atomically before publishing the index (no undercount race).
  if (intentIndexInit.has(directory)) {
    let buffered = pendingIntentIndexUpdates.get(directory);
    if (!buffered) {
      buffered = new Map();
      pendingIntentIndexUpdates.set(directory, buffered);
    }
    buffered.set(file, entry);
  }
}

export async function writeIntent(file: string, value: NodeLinkIntent): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, file);
  const directory = await open(path.dirname(file), 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
  recordIntentInIndex(file, value);
}

export async function loadRetainedIntent(intentFile: string): Promise<NodeLinkIntent | undefined> {
  let raw: string;
  try {
    raw = await readFile(intentFile, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new NodeLinkFailure('INTENT_CORRUPT', 'Stored node command requires reconciliation.');
  }
  if (!isIntent(value))
    throw new NodeLinkFailure('INTENT_CORRUPT', 'Stored node command requires reconciliation.');
  recordIntentInIndex(intentFile, value);
  return value;
}

export async function ensureIntentIndex(directory: string): Promise<IntentDirectoryIndex> {
  const existing = intentIndexes.get(directory);
  if (existing) return existing;
  const inflight = intentIndexInit.get(directory);
  if (inflight) return inflight;
  const load = (async (): Promise<IntentDirectoryIndex> => {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const names = await readdir(directory);
    const entries = new Map<string, IntentIndexEntry>();
    for (const name of names) {
      if (INTENT_FILE_PATTERN.test(name)) {
        entries.set(path.join(directory, name), { pruneAfter: undefined });
      }
    }
    const buffered = pendingIntentIndexUpdates.get(directory);
    if (buffered) {
      for (const [file, entry] of buffered) {
        entries.set(file, entry);
      }
      pendingIntentIndexUpdates.delete(directory);
    }
    const index: IntentDirectoryIndex = {
      entries,
      lastPruneAt: 0,
      lastDiagnosticLogAt: 0,
      readdirCount: 1,
      pruneReadCount: 0,
      evictedCount: 0,
    };
    intentIndexes.set(directory, index);
    return index;
  })();
  intentIndexInit.set(directory, load);
  try {
    return await load;
  } finally {
    intentIndexInit.delete(directory);
    pendingIntentIndexUpdates.delete(directory);
  }
}

export async function syncIntentIndexFromDisk(
  directory: string,
  index: IntentDirectoryIndex,
): Promise<number> {
  const names = await readdir(directory);
  index.readdirCount += 1;
  const onDisk = new Set<string>();
  let added = 0;
  for (const name of names) {
    if (INTENT_FILE_PATTERN.test(name)) {
      const fullPath = path.join(directory, name);
      onDisk.add(fullPath);
      if (!index.entries.has(fullPath)) {
        index.entries.set(fullPath, { pruneAfter: undefined });
        added += 1;
      }
    }
  }
  for (const tracked of index.entries.keys()) {
    if (!onDisk.has(tracked)) index.entries.delete(tracked);
  }
  return added;
}

export function getNodeLinkIntentIndexStatsForTests(directory: string): {
  indexedCount: number;
  readdirCount: number;
  pruneReadCount: number;
  evictedCount: number;
} | null {
  const index = intentIndexes.get(directory);
  if (!index) return null;
  return {
    indexedCount: index.entries.size,
    readdirCount: index.readdirCount,
    pruneReadCount: index.pruneReadCount,
    evictedCount: index.evictedCount,
  };
}

async function pruneSettledIntent(
  file: string,
  now: number,
  index: IntentDirectoryIndex,
  isPendingKey: (key: string) => boolean,
): Promise<void> {
  let raw: string;
  try {
    index.pruneReadCount += 1;
    raw = await readFile(file, 'utf8');
  } catch (error) {
    // A concurrent prune sweep may already have unlinked this intent file.
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      index.entries.delete(file);
      return;
    }
    throw error;
  }
  const value: unknown = JSON.parse(raw);
  if (!isIntent(value))
    throw new NodeLinkFailure('INTENT_CORRUPT', 'Cannot prune an invalid intent.');
  const entry = buildIntentIndexEntry(value);
  if (
    entry.pruneAfter === null ||
    entry.pruneAfter === undefined ||
    entry.pruneAfter >= now ||
    (entry.pendingKey !== undefined && isPendingKey(entry.pendingKey))
  ) {
    index.entries.set(file, entry);
    return;
  }
  try {
    await unlink(file);
  } catch (error) {
    // Another concurrent prune sweep may have unlinked this file after our read.
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      index.entries.delete(file);
      return;
    }
    throw error;
  }
  index.entries.delete(file);
}

export async function pruneSettledIntents(
  directory: string,
  currentFile: string,
  isPendingKey: (key: string) => boolean,
  force = false,
): Promise<void> {
  const index = await ensureIntentIndex(directory);
  const now = Date.now();
  if (!force && now - index.lastPruneAt < INTENT_PRUNE_INTERVAL_MS) return;
  index.lastPruneAt = now;
  const files: string[] = [];
  for (const [file, entry] of index.entries) {
    if (file === currentFile) continue;
    if (entry.pruneAfter === undefined || (entry.pruneAfter !== null && entry.pruneAfter < now)) {
      files.push(file);
    }
  }
  // Each batch settles completely before its first failure in file order is thrown, so no read
  // or unlink is still running when the caller sees it, and no later batch starts.
  for (let start = 0; start < files.length; start += INTENT_PRUNE_BATCH) {
    const results = await Promise.allSettled(
      files
        .slice(start, start + INTENT_PRUNE_BATCH)
        .map((file) => pruneSettledIntent(file, now, index, isPendingKey)),
    );
    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failed) throw failed.reason;
  }
}
