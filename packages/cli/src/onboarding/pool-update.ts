// onboarding/pool-update.ts: change one slot of the pool file on top of what is on disk now.
// `project add` runs for minutes; Command Center may edit other slots meanwhile.
import { existsSync, realpathSync } from 'node:fs';

import { acquireLock, GUARD_WAIT_MS, WorkspaceLockedError } from './onboarding-lock.js';
import {
  backfillMetroPort,
  defaultDevServerResource,
  defaultResources,
  type PoolConfig,
  type PoolSlot,
  readPool,
  registerSlot,
  writePool,
} from './pool-config.js';

const POOL_LOCK_WAIT_MS = 5_000;

/**
 * Re-read the pool under a short lock beside it, apply `change`, and write when it returns true.
 * `pool`, the caller's copy, then holds what is on disk.
 */
export function updatePool(
  poolPath: string,
  pool: PoolConfig,
  change: (pool: PoolConfig) => boolean,
): void {
  const file = existsSync(poolPath) ? realpathSync(poolPath) : poolPath;
  const release = acquirePoolLock(`${file}.lock`, file);
  try {
    const fresh = readPool(poolPath);
    if (change(fresh)) writePool(poolPath, fresh);
    Object.assign(pool, fresh);
  } finally {
    release();
  }
}

function acquirePoolLock(lock: string, file: string): () => void {
  const deadline = Date.now() + POOL_LOCK_WAIT_MS;
  for (;;) {
    try {
      return acquireLock(lock, file, GUARD_WAIT_MS);
    } catch (error) {
      // A holder keeps this lock for one read and one write.
      if (!(error instanceof WorkspaceLockedError) || Date.now() >= deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

export type SlotRegistration = { added: true } | { added: false; backfilled: string[] };

/** Add slot `n` of a project, or fill platform resources an older registration lacks. */
export function registerProjectSlot(
  poolPath: string,
  pool: PoolConfig,
  slot: Omit<PoolSlot, 'resources'> & { platform: string },
  short: string,
  n: number,
): SlotRegistration {
  let result: SlotRegistration = { added: true };
  updatePool(poolPath, pool, (fresh) => {
    const defaults = () => defaultResources(slot.platform, short, n, fresh);
    const existing = fresh.slots.find((entry) => entry.id === slot.id);
    if (!existing) {
      const devServer = defaultDevServerResource(fresh);
      return registerSlot(fresh, {
        ...slot,
        resources: { 'dev-server': devServer, ...defaults() },
      });
    }
    // Merge-only: user-edited values win.
    const metroPort = backfillMetroPort(fresh, existing);
    const missing = Object.entries(defaults()).filter(([key]) => !existing.resources?.[key]);
    result = {
      added: false,
      backfilled: [
        ...(metroPort === null ? [] : ['dev-server.metro_port']),
        ...missing.map(([key]) => key),
      ],
    };
    existing.resources = { ...Object.fromEntries(missing), ...existing.resources };
    return result.backfilled.length > 0;
  });
  return result;
}
