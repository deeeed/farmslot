import { AsyncLocalStorage } from 'node:async_hooks';

import type { RunBundleLockTime } from './types.js';

interface BundleOpFrame {
  /** Wall time of the timed operations this one awaited directly. */
  childMs: number;
}

const bundleOps = new AsyncLocalStorage<BundleOpFrame>();
const lockTimes = new AsyncLocalStorage<RunBundleLockTime>();

export function currentLockTime(): RunBundleLockTime | undefined {
  return lockTimes.getStore();
}

/**
 * Adds `operation`'s self time (its wall time minus the timed operations it ran inside) to the
 * measured caller's `opsMs[name]`, so the names do not count the same time twice. Outside a
 * measured operation it only runs it. Concurrent children can exceed their parent's wall time;
 * the parent's self time then reads 0. Times are summed unrounded, so many sub-millisecond
 * calls (fsyncs, record writes) still add up; a reader rounds once.
 *
 * Public through the package index; store code here calls it through the timed operation wrappers.
 */
export async function timeBundleOp<T>(name: string, operation: () => Promise<T>): Promise<T> {
  const time = lockTimes.getStore();
  if (!time) return operation();
  const parent = bundleOps.getStore();
  const frame: BundleOpFrame = { childMs: 0 };
  const start = performance.now();
  try {
    return await bundleOps.run(frame, operation);
  } finally {
    const elapsed = performance.now() - start;
    if (parent) parent.childMs += elapsed;
    const ops = (time.opsMs ??= {});
    const entry = (ops[name] ??= { count: 0, ms: 0 });
    entry.count += 1;
    entry.ms += Math.max(0, elapsed - frame.childMs);
  }
}

/**
 * Adds the bundle-lock waits and holds `operation` causes to `time`. A nested call shares its
 * caller's record; a lock taken inside another lock's hold counts in both holds.
 */
export function withRunBundleLockTime<T>(
  time: RunBundleLockTime,
  operation: () => Promise<T>,
): Promise<T> {
  if (lockTimes.getStore()) return operation();
  return lockTimes.run(time, operation);
}
