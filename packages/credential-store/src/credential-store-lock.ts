import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { farmslotHome } from '@farmslot/protocol/node/farmslot-home';

import {
  markCredentialStoreLockHeld,
  markCredentialStoreLockReleased,
} from './credential-lock-state.js';
import {
  type CredentialStore,
  credentialStorePath,
  loadCredentialStore,
  saveCredentialStore,
} from './credential-store.js';

const LOCK_RETRY_COUNT = 20;
const LOCK_RETRY_MS = 25;
const UNREADABLE_LOCK_GRACE_MS = 5_000;

export interface CredentialStoreLockOptions {
  env?: NodeJS.ProcessEnv;
  beforeRead?: () => void;
}

export class CredentialStoreRefusalError extends Error {
  constructor(
    message: string,
    readonly diagnostic?: string,
  ) {
    super(message);
    this.name = 'CredentialStoreRefusalError';
  }
}

export function withCredentialStoreLock<T>(
  fn: (store: CredentialStore) => { next: CredentialStore; result: T },
  options: CredentialStoreLockOptions = {},
): T {
  return withCredentialLock(() => {
    const env = options.env ?? process.env;
    options.beforeRead?.();
    const path = credentialStorePath(env);
    const current = loadCredentialStore(path);
    const { next, result } = fn(current);
    if (next !== current) saveCredentialStore(next, path);
    return result;
  }, options.env);
}

export function withCredentialLock<T>(fn: () => T, env: NodeJS.ProcessEnv = process.env): T {
  const lockPath = join(farmslotHome(env), 'credentials.lock');
  const release = acquireCredentialStoreLock(lockPath);
  try {
    return fn();
  } finally {
    release();
  }
}

export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function acquireCredentialStoreLock(lockPath: string): () => void {
  // The home may not exist yet. Creating it here does not create the store.
  const home = dirname(lockPath);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  for (let attempt = 0; attempt <= LOCK_RETRY_COUNT; attempt += 1) {
    if (tryCreateLock(lockPath)) {
      markCredentialStoreLockHeld(lockPath);
      return () => releaseCredentialStoreLock(lockPath);
    }
    if (lockIsStale(lockPath) && reclaimStaleLock(lockPath)) continue;
    if (attempt < LOCK_RETRY_COUNT) waitSynchronously(LOCK_RETRY_MS);
  }
  throw new CredentialStoreRefusalError(
    'Another Farmslot process is writing the credential store.\n' +
      'Next: wait for it to finish, or stop that process and retry.',
    `credential store lock contention at ${lockPath}; holder pid ${readLockPid(lockPath)}`,
  );
}

/**
 * Links a complete file into place, so no reader ever sees a lock without its holder.
 * The content stays a bare pid: older versions delete a lock they cannot read as a number.
 */
function tryCreateLock(lockPath: string): boolean {
  const partial = `${lockPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(partial, `${process.pid}\n`, { mode: 0o600, flag: 'wx' });
    linkSync(partial, lockPath);
  } catch (error) {
    rmSync(partial, { force: true });
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return false;
  }
  try {
    unlinkSync(partial);
  } catch (error) {
    // The caller gets no release for a failed attempt, so take the lock back down.
    unlinkSync(lockPath);
    throw error;
  }
  return true;
}

/**
 * Only the holder of the reclaim guard may delete a dead holder's lock. Without it, two
 * waiters could both see the dead pid and the slower one would delete the faster one's new
 * lock. A guard left by a crash is itself a stale lock, reclaimed the same way.
 */
function reclaimStaleLock(lockPath: string): boolean {
  const guardPath = `${lockPath}.reclaim`;
  if (!tryCreateLock(guardPath)) {
    if (lockIsStale(guardPath)) reclaimStaleLock(guardPath);
    return false;
  }
  try {
    if (!lockIsStale(lockPath)) return false;
    rmSync(lockPath, { force: true });
    return true;
  } finally {
    unlinkSync(guardPath);
  }
}

function lockIsStale(lockPath: string): boolean {
  const holder = readLockPid(lockPath);
  if (holder === null) return false;
  if (Number.isInteger(holder) && holder > 0) return !processIsAlive(holder);
  // Only older versions leave an empty lock: they create the file, then write the pid. The wait
  // makes a live one unlikely to lose it. Sharing a home with them is not covered by the
  // no-lost-writes guarantee, because the age of a file cannot prove that its owner is dead.
  const modifiedAt = statSync(lockPath, { throwIfNoEntry: false })?.mtimeMs;
  return modifiedAt !== undefined && Date.now() - modifiedAt > UNREADABLE_LOCK_GRACE_MS;
}

function releaseCredentialStoreLock(lockPath: string): void {
  markCredentialStoreLockReleased(lockPath);
  if (readLockPid(lockPath) === process.pid) unlinkSync(lockPath);
}

/** Null when there is no lock file. */
function readLockPid(lockPath: string): number | null {
  try {
    return Number(readFileSync(lockPath, 'utf8').trim());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function waitSynchronously(milliseconds: number): void {
  const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(waitBuffer, 0, 0, milliseconds);
}
