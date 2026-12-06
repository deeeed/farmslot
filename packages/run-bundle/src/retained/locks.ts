import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import lockfile from 'proper-lockfile';

import { finishRunBundleMigration, readMigration } from './migration-journal.js';
import { currentLockTime, timeBundleOp } from './timing.js';
import {
  type BundleLockHold,
  hasCode,
  type RunBundleStore,
  STORE_LOCK,
  STORE_LOCK_HOLD_LIMIT_MS,
} from './types.js';

interface BundleLockWaitBudget {
  remainingMs: number;
}

const lockWaitBudgets = new AsyncLocalStorage<BundleLockWaitBudget>();
const bundleLockQueues = new Map<string, Promise<void>>();
const bundleLockHolders = new Map<string, { label: string; since: number; holdLimitMs: number }>();

const STALL_CHECK_MS = 10_000;
const SLOW_LOCK_WAIT_MS = 10_000;

/** A holder label without its run id or bundle digest, so holds of one kind add up. */
function holdKind(label: string): string {
  if (label.startsWith('bundle-repair-')) return 'repair';
  return label.replace(/ of run \S+$/u, '').replace(/\.lock$/u, '') || label;
}

function lockWaitExpired(name: string, lockfilePath: string): Error {
  return Object.assign(
    new Error(
      `Run bundle lock ${name} wait budget exhausted; storage is busy. Retry once queued captures finish.`,
    ),
    { code: 'ELOCKED', file: lockfilePath },
  );
}

/** True once `turn` resolves, false if `ms` passes first. */
function resolvedWithin(turn: Promise<true>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    turn,
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Waits for `previous` (which never rejects); rejects once this process's holder is past its limit. */
async function waitForBundleLockTurn(
  previous: Promise<void>,
  lockfilePath: string,
  name: string,
  enqueuedAt: number,
): Promise<void> {
  const turn = previous.then(() => true as const);
  const budget = lockWaitBudgets.getStore();
  const startedAt = Date.now();
  const deadline = budget ? startedAt + budget.remainingMs : Infinity;
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw lockWaitExpired(name, lockfilePath);
      const holder = bundleLockHolders.get(lockfilePath);
      const untilStalled = holder
        ? holder.since + holder.holdLimitMs - Date.now() + 1
        : STALL_CHECK_MS;
      if (
        await resolvedWithin(turn, Math.max(1, Math.min(untilStalled, STALL_CHECK_MS, remaining)))
      ) {
        if (Date.now() >= deadline) throw lockWaitExpired(name, lockfilePath);
        return;
      }
      const current = bundleLockHolders.get(lockfilePath);
      if (!current || Date.now() - current.since <= current.holdLimitMs) continue;
      const message = `Run bundle lock ${name} has been held by ${current.label} for ${Math.round((Date.now() - current.since) / 1000)}s, past its ${Math.round(current.holdLimitMs / 1000)}s limit; gave up after waiting ${Math.round((Date.now() - enqueuedAt) / 1000)}s. Retry once it finishes.`;
      console.warn(`[run-bundle] ${message}`);
      throw Object.assign(new Error(message), { code: 'ELOCKED', file: lockfilePath });
    }
  } finally {
    if (budget) budget.remainingMs -= Date.now() - startedAt;
  }
}

export function bundleLockOptions(store: RunBundleStore, name: string) {
  return { lockfilePath: path.join(store.runsDir, name), realpath: false, stale: 30_000 };
}

/** Bound cumulative queue waits without interrupting a holder or admitting a timed-out writer. */
export function withRunBundleLockWaitBudget<T>(
  waitMs: number,
  operation: () => Promise<T>,
): Promise<T> {
  // A nested package operation shares its caller's remaining allowance.
  if (lockWaitBudgets.getStore()) return operation();
  return lockWaitBudgets.run({ remainingMs: waitMs }, operation);
}

/** Charge a capture predecessor to the same budget as its subsequent storage locks. */
export function waitForRunBundleQueueTurn(previous: Promise<void>, name: string): Promise<void> {
  if (!lockWaitBudgets.getStore()) return previous;
  return waitForBundleLockTurn(previous, name, name, Date.now());
}

/** One cross-process lock covers capacity reservations, commit and GC. */
export function withRunBundleStoreLock<T>(
  store: RunBundleStore,
  fn: () => Promise<T>,
  hold: BundleLockHold = {},
): Promise<T> {
  return withBundleLock(store, STORE_LOCK, hold, fn);
}

/** Rollback releases charged bytes even after publication has exhausted its allowance. */
export function withRunBundleCleanupLock<T>(
  store: RunBundleStore,
  cleanup: () => Promise<T>,
): Promise<T> {
  return lockWaitBudgets.exit(() => withRunBundleStoreLock(store, cleanup));
}

async function acquireLockfile(
  name: string,
  options: ReturnType<typeof bundleLockOptions>,
): Promise<() => Promise<void>> {
  const budget = lockWaitBudgets.getStore();
  const startedAt = Date.now();
  if (budget && budget.remainingMs <= 0) throw lockWaitExpired(name, options.lockfilePath);
  let release: () => Promise<void>;
  try {
    release = await lockfile.lock(options.lockfilePath, {
      ...options,
      update: 2_000,
      retries: {
        retries: budget ? Math.min(1500, Math.floor(budget.remainingMs / 50)) : 1500,
        factor: 1,
        minTimeout: 20,
        maxTimeout: 50,
      },
    });
  } catch (error) {
    if (!hasCode(error, 'ELOCKED')) throw error;
    throw Object.assign(
      new Error(
        `Run bundle lock retries exhausted: ${options.lockfilePath}; waiting process ${process.pid}`,
        { cause: error },
      ),
      { code: 'ELOCKED', file: options.lockfilePath },
    );
  } finally {
    if (budget) budget.remainingMs -= Date.now() - startedAt;
  }
  if (budget && budget.remainingMs <= 0) {
    await release();
    throw lockWaitExpired(name, options.lockfilePath);
  }
  return release;
}

async function verifyStorePairingLocked(store: RunBundleStore): Promise<void> {
  await timeBundleOp('pairingCheck', async () => {
    const migration = await readMigration(store.runsDir);
    if (migration?.phase === 'verified') await finishRunBundleMigration(migration);
    const current: RunBundleStore = JSON.parse(
      await readFile(path.join(store.runsDir, 'bundle-store.json'), 'utf8'),
    );
    if (current.id !== store.id || (!store.tier && current.root !== store.root))
      throw new Error('Run bundle store pairing changed; reopen the store.');
  });
}

export async function withBundleLock<T>(
  store: RunBundleStore,
  name: string,
  hold: BundleLockHold,
  fn: () => Promise<T>,
  checkPairing = true,
): Promise<T> {
  const options = bundleLockOptions(store, name);
  const enqueuedAt = Date.now();
  const execute = async () => {
    const release = await acquireLockfile(name, options);
    const holder = {
      label: hold.label ?? name,
      since: Date.now(),
      holdLimitMs: hold.holdLimitMs ?? STORE_LOCK_HOLD_LIMIT_MS,
    };
    const waited = holder.since - enqueuedAt;
    const time = currentLockTime();
    const kind = holdKind(holder.label);
    if (time) {
      time.acquisitions += 1;
      time.waitMs += waited;
      const entry = ((time.holds ??= {})[kind] ??= { count: 0, waitMs: 0, heldMs: 0 });
      entry.count += 1;
      entry.waitMs += waited;
    }
    if (waited >= SLOW_LOCK_WAIT_MS)
      console.warn(
        `[run-bundle] ${holder.label} waited ${(waited / 1000).toFixed(1)}s for ${name}`,
      );
    bundleLockHolders.set(options.lockfilePath, holder);
    try {
      if (checkPairing && name === STORE_LOCK) await verifyStorePairingLocked(store);
      return await fn();
    } finally {
      const heldMs = Date.now() - holder.since;
      if (time) {
        time.heldMs += heldMs;
        time.holds![kind]!.heldMs += heldMs;
      }
      if (heldMs >= SLOW_LOCK_WAIT_MS)
        console.warn(
          `[run-bundle] ${holder.label} held ${name} for ${(heldMs / 1000).toFixed(1)}s`,
        );
      if (bundleLockHolders.get(options.lockfilePath) === holder)
        bundleLockHolders.delete(options.lockfilePath);
      await release();
    }
  };
  // Local work queues behind its owner instead of spending filesystem retries
  // while that same process captures, repairs or collects another run's bytes.
  // A failed or timed-out caller rejects alone: the queue tail settles only once
  // its predecessors have, so later callers still line up behind the holder.
  const previous = bundleLockQueues.get(options.lockfilePath) ?? Promise.resolve();
  const pending = waitForBundleLockTurn(previous, options.lockfilePath, name, enqueuedAt).then(
    execute,
  );
  // Completion only: a tail keeps no result alive once its own work has settled.
  const tail = Promise.allSettled([previous, pending]).then(() => undefined);
  bundleLockQueues.set(options.lockfilePath, tail);
  void tail.then(() => {
    if (bundleLockQueues.get(options.lockfilePath) === tail)
      bundleLockQueues.delete(options.lockfilePath);
  });
  return pending;
}
