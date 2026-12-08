import { readdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';

import {
  isNodeLinkReceipt,
  isNodeLinkTerminal,
  NODE_LINK_RECEIPT_RETENTION_MS,
  nodeLinkCommandDeadline,
  NodeLinkFailure,
  type NodeLinkReceipt,
} from '@farmslot/protocol';

export const RECEIPT_FILE_PATTERN = /^[a-f0-9]{64}\.json$/;
export const RECEIPT_PRUNE_INTERVAL_MS = 30_000;
export const RECEIPT_DIAGNOSTIC_LOG_INTERVAL_MS = 5 * 60_000;
const RECEIPT_PRUNE_BATCH = 32;

export interface ReceiptCapacitySummary {
  total: number;
  uncertain: number;
  nonTerminal: number;
  customKey: number;
  settledConfirmed: number;
}

export interface ReceiptCapacityState {
  lastPruneAt: number;
  lastDiagnosticLogAt: number;
  relief?: Promise<boolean>;
}

export interface PruneReceiptsOptions {
  root: string;
  capacity: number;
  force: boolean;
  now: number;
  isActive: (commandId: string) => boolean;
  clearPendingIndex: (receipt: NodeLinkReceipt) => Promise<void>;
}

export interface PruneReceiptsResult {
  evicted: number;
  remaining: number;
  summary: ReceiptCapacitySummary;
}

interface EvictionCandidate {
  file: string;
  expired: boolean;
  settledAt: number;
  expiresAt: number;
}

const missing = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

export async function listReceiptFiles(root: string): Promise<string[]> {
  const entries = await readdir(root);
  return entries.filter((entry) => RECEIPT_FILE_PATTERN.test(entry));
}

export function computeReceiptEvictionTarget(capacity: number): number {
  return Math.max(0, Math.min(Math.floor(capacity * 0.75), capacity - 1));
}

export function isEvictableSettledReceipt(
  receipt: NodeLinkReceipt,
  isActive: (commandId: string) => boolean,
): receipt is NodeLinkReceipt & { settledAt: number } {
  return (
    nodeLinkCommandDeadline(receipt.commandId) === receipt.expiresAt &&
    !isActive(receipt.commandId) &&
    isNodeLinkTerminal(receipt.state) &&
    receipt.closeoutConfirmed === true &&
    typeof receipt.settledAt === 'number' &&
    Number.isFinite(receipt.settledAt)
  );
}

function isRetentionExpired(
  receipt: NodeLinkReceipt & { settledAt: number },
  now: number,
): boolean {
  return Math.max(receipt.expiresAt, receipt.settledAt) + NODE_LINK_RECEIPT_RETENTION_MS < now;
}

function compareEvictionCandidates(a: EvictionCandidate, b: EvictionCandidate): number {
  if (a.expired !== b.expired) return a.expired ? -1 : 1;
  if (a.settledAt !== b.settledAt) return a.settledAt - b.settledAt;
  if (a.expiresAt !== b.expiresAt) return a.expiresAt - b.expiresAt;
  return a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
}

async function readReceiptForPrune(file: string): Promise<NodeLinkReceipt | undefined> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new NodeLinkFailure('RECEIPT_CORRUPT', 'Cannot prune an invalid receipt.');
  }
  if (!isNodeLinkReceipt(value)) {
    throw new NodeLinkFailure('RECEIPT_CORRUPT', 'Cannot prune an invalid receipt.');
  }
  return value;
}

async function unlinkReceiptIfPresent(file: string): Promise<boolean> {
  try {
    await unlink(file);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

async function runSettledBatches<T, R>(
  items: T[],
  batchSize: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const outputs: R[] = [];
  for (let start = 0; start < items.length; start += batchSize) {
    const results = await Promise.allSettled(items.slice(start, start + batchSize).map(worker));
    const failed = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failed) throw failed.reason;
    for (const result of results) {
      if (result.status === 'fulfilled') outputs.push(result.value);
    }
  }
  return outputs;
}

function classifyReceipt(receipt: NodeLinkReceipt, summary: ReceiptCapacitySummary): void {
  if (!isNodeLinkTerminal(receipt.state)) {
    summary.nonTerminal += 1;
    return;
  }
  if (!receipt.closeoutConfirmed) {
    summary.uncertain += 1;
    return;
  }
  if (nodeLinkCommandDeadline(receipt.commandId) !== receipt.expiresAt) {
    summary.customKey += 1;
    return;
  }
  summary.settledConfirmed += 1;
}

async function evictSettledCandidate(
  file: string,
  isActive: (commandId: string) => boolean,
  clearPendingIndex: (receipt: NodeLinkReceipt) => Promise<void>,
): Promise<boolean> {
  const receipt = await readReceiptForPrune(file);
  if (!receipt || !isEvictableSettledReceipt(receipt, isActive)) return false;
  await clearPendingIndex(receipt);
  return unlinkReceiptIfPresent(file);
}

/**
 * Prunes settled receipts past the retention window. When `force` is true and the
 * receipt directory is still at or above `capacity`, evicts the oldest deadline-bearing,
 * terminal, closeout-confirmed receipts down to 75% headroom (prioritizing already-expired
 * deadlines first). Active, non-terminal, unconfirmed (`closeoutConfirmed !== true`),
 * corrupt, and custom non-deadline receipts are never evicted.
 */
export async function pruneAndEvictReceipts(
  options: PruneReceiptsOptions,
): Promise<PruneReceiptsResult> {
  const { root, capacity, force, now, isActive, clearPendingIndex } = options;
  const entries = await listReceiptFiles(root);
  const candidates: EvictionCandidate[] = [];
  const summary: ReceiptCapacitySummary = {
    total: 0,
    uncertain: 0,
    nonTerminal: 0,
    customKey: 0,
    settledConfirmed: 0,
  };
  let evicted = 0;

  await runSettledBatches(entries, RECEIPT_PRUNE_BATCH, async (entry) => {
    const file = path.join(root, entry);
    const receipt = await readReceiptForPrune(file);
    if (!receipt) return;
    if (isEvictableSettledReceipt(receipt, isActive) && isRetentionExpired(receipt, now)) {
      await clearPendingIndex(receipt);
      if (await unlinkReceiptIfPresent(file)) evicted += 1;
      return;
    }
    classifyReceipt(receipt, summary);
    if (force && isEvictableSettledReceipt(receipt, isActive)) {
      candidates.push({
        file,
        expired: receipt.expiresAt <= now,
        settledAt: receipt.settledAt,
        expiresAt: receipt.expiresAt,
      });
    }
  });

  let remaining = (await listReceiptFiles(root)).length;
  if (force && remaining >= capacity && candidates.length > 0) {
    candidates.sort(compareEvictionCandidates);
    const targetSize = computeReceiptEvictionTarget(capacity);
    let cursor = 0;
    while (remaining > targetSize && cursor < candidates.length) {
      const needed = remaining - targetSize;
      const batch = candidates.slice(cursor, cursor + Math.min(RECEIPT_PRUNE_BATCH, needed));
      cursor += batch.length;
      const outcomes = await runSettledBatches(batch, RECEIPT_PRUNE_BATCH, (candidate) =>
        evictSettledCandidate(candidate.file, isActive, clearPendingIndex),
      );
      const removed = outcomes.filter(Boolean).length;
      evicted += removed;
      remaining = Math.max(0, remaining - removed);
      summary.settledConfirmed = Math.max(0, summary.settledConfirmed - removed);
    }
    remaining = (await listReceiptFiles(root)).length;
  }

  summary.total = remaining;
  return { evicted, remaining, summary };
}

function maybeLogCapacityDiagnostics(
  state: ReceiptCapacityState,
  capacity: number,
  now: number,
  result: PruneReceiptsResult,
): void {
  const { evicted, remaining, summary } = result;
  if (remaining >= capacity) {
    if (now - state.lastDiagnosticLogAt < RECEIPT_PRUNE_INTERVAL_MS) return;
    state.lastDiagnosticLogAt = now;
    console.warn(
      `[node-link] receipt capacity reached (${remaining}/${capacity}; ` +
        `uncertain=${summary.uncertain}, nonTerminal=${summary.nonTerminal}, ` +
        `customKey=${summary.customKey}, settledConfirmed=${summary.settledConfirmed})`,
    );
    return;
  }
  const uncertainWarnThreshold = Math.max(16, Math.floor(capacity * 0.25));
  if (
    evicted > 0 &&
    summary.uncertain >= uncertainWarnThreshold &&
    now - state.lastDiagnosticLogAt >= RECEIPT_DIAGNOSTIC_LOG_INTERVAL_MS
  ) {
    state.lastDiagnosticLogAt = now;
    console.warn(
      `[node-link] evicted ${evicted} settled receipt(s) under capacity pressure ` +
        `(${remaining}/${capacity} remaining; uncertain=${summary.uncertain}, ` +
        `nonTerminal=${summary.nonTerminal}, customKey=${summary.customKey})`,
    );
  }
}

async function runCapacityRelief(
  state: ReceiptCapacityState,
  options: Omit<PruneReceiptsOptions, 'force' | 'now'>,
  before: number,
): Promise<boolean> {
  const now = Date.now();
  state.lastPruneAt = now;
  const result = await pruneAndEvictReceipts({ ...options, force: true, now });
  maybeLogCapacityDiagnostics(state, options.capacity, now, result);
  return result.remaining < before || result.remaining < options.capacity;
}

export async function ensureReceiptCapacity(
  state: ReceiptCapacityState,
  options: Omit<PruneReceiptsOptions, 'force' | 'now'>,
): Promise<void> {
  let count = (await listReceiptFiles(options.root)).length;
  if (count < options.capacity) {
    const now = Date.now();
    if (now - state.lastPruneAt < RECEIPT_PRUNE_INTERVAL_MS) return;
    state.lastPruneAt = now;
    await pruneAndEvictReceipts({ ...options, force: false, now });
    return;
  }
  while (count >= options.capacity) {
    if (state.relief) {
      const freed = await state.relief;
      count = (await listReceiptFiles(options.root)).length;
      if (!freed || count < options.capacity) break;
      continue;
    }
    const relief = runCapacityRelief(state, options, count);
    state.relief = relief;
    try {
      await relief;
    } finally {
      if (state.relief === relief) state.relief = undefined;
    }
    count = (await listReceiptFiles(options.root)).length;
    break;
  }
  if (count >= options.capacity) {
    throw new NodeLinkFailure(
      'CAPACITY',
      'Receipt capacity reached; uncertain keys are never evicted.',
      { admitted: false },
    );
  }
}
