// pool-lock.ts: the short lock beside a pool file. `project add` runs for minutes while Command
// Center edits other slots, so each writer holds this for one read and one write.
import { existsSync, realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

import { acquireLock, GUARD_WAIT_MS, WorkspaceLockedError } from './onboarding-lock.js';

export const POOL_LOCK_WAIT_MS = 5_000;

/** Take the lock of `poolPath`, or throw `WorkspaceLockedError` while another process holds it. */
export function tryPoolFileLock(poolPath: string): () => void {
  // A linked pool file is replaced at its target, so that is where its writers meet.
  const file = existsSync(poolPath) ? realpathSync(poolPath) : poolPath;
  return acquireLock(`${file}.lock`, file, GUARD_WAIT_MS);
}

/** Run `write` holding the lock, waiting without blocking the event loop. */
export async function withPoolFileLock<T>(poolPath: string, write: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + POOL_LOCK_WAIT_MS;
  let release: (() => void) | undefined;
  while (!release) {
    try {
      release = tryPoolFileLock(poolPath);
    } catch (error) {
      if (!(error instanceof WorkspaceLockedError) || Date.now() >= deadline) throw error;
      await delay(20);
    }
  }
  try {
    return await write();
  } finally {
    release();
  }
}
