// onboarding/onboarding-lock.ts — the `.onboarding.lock` file primitives behind withWorkspaceLock:
// atomic acquire, a reap guard, and reclamation of locks whose holder has exited.
import { createHash, randomUUID } from 'node:crypto';
import { linkSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';

export class WorkspaceLockedError extends Error {}

/**
 * Take `lock`, returning its release. The file appears with its owner already written (a link to
 * a complete staged file), so a reader never sees an empty lock. Release removes only the file
 * this call created.
 */
export function acquireLock(lock: string, guarded: string, guardWaitMs: number): () => void {
  const token = `${process.pid} ${randomUUID()}\n`;
  const staged = `${lock}.${randomUUID()}`;
  writeFileSync(staged, token, { flag: 'wx', mode: 0o600 });
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        linkSync(staged, lock);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 1) throw error;
        reapDeadLock(lock, guarded, guardWaitMs);
      }
    }
  } finally {
    rmSync(staged, { force: true });
  }
  return () => {
    // Under the reap guard, so a reaper never sees this owner's file vanish and a successor's
    // appear between its read and its unlink. A different file here was replaced by hand: leave it.
    withReapGuard(lock, guarded, guardWaitMs, () => {
      if (readIfPresent(lock) === token) rmSync(lock, { force: true });
    });
  };
}

/** How long to wait for the reap guard, whose holder keeps it for one read and one unlink. */
export const GUARD_WAIT_MS = 1_000;

/**
 * Run `operation` holding `<lock>.reap`, the guard both reapers and releasing owners take, so the
 * lock file can change under it only by a new acquisition, which its presence prevents. The guard
 * carries its holder's PID and token (linked atomically like the main lock), so if a holder dies
 * mid-release or mid-reap the next caller safely reclaims it instead of timing out forever.
 */
function withReapGuard<T>(lock: string, guarded: string, waitMs: number, operation: () => T): T {
  const guard = `${lock}.reap`;
  const token = `${process.pid} ${randomUUID()}\n`;
  const staged = `${guard}.${randomUUID()}`;
  writeFileSync(staged, token, { flag: 'wx', mode: 0o600 });
  const deadline = Date.now() + waitMs;
  try {
    for (;;) {
      try {
        linkSync(staged, guard);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const current = readGuard(guard);
        if (current === undefined) continue;
        if (current !== 'dir') {
          const holder = parseLockPid(current);
          if (holder !== undefined && !processAlive(holder)) {
            if (reclaimDeadGuard(guard, current, waitMs)) continue;
          }
        }
        if (Date.now() >= deadline) {
          throw new WorkspaceLockedError(
            `another onboarding command is reclaiming the lock on ${guarded}; retry, or remove ${guard} if no farmslot command is running`,
          );
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
  } finally {
    rmSync(staged, { force: true });
  }
  try {
    return operation();
  } finally {
    if (readGuard(guard) === token) rmSync(guard, { force: true });
  }
}

/**
 * Serialize reclamation of one specific dead `.reap` file so concurrent reapers cannot unlink a
 * live successor's `.reap` after the first reaper removes the dead one.
 */
function reclaimDeadGuard(guard: string, expected: string, waitMs: number): boolean {
  const key = createHash('sha256').update(expected).digest('hex').slice(0, 16);
  const claim = `${guard}.reclaim.${key}`;
  const token = `${process.pid} ${randomUUID()}\n`;
  const staged = `${claim}.${randomUUID()}`;
  writeFileSync(staged, token, { flag: 'wx', mode: 0o600 });
  try {
    linkSync(staged, claim);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const existing = readGuard(claim);
    if (existing && existing !== 'dir') {
      const claimer = parseLockPid(existing);
      const stat = statSync(claim, { throwIfNoEntry: false });
      if (
        claimer !== undefined &&
        !processAlive(claimer) &&
        stat &&
        Date.now() - stat.mtimeMs >= waitMs &&
        readGuard(guard) === expected &&
        readGuard(claim) === existing
      ) {
        rmSync(claim, { force: true });
      }
    }
    return false;
  } finally {
    rmSync(staged, { force: true });
  }
  try {
    if (readGuard(guard) === expected) rmSync(guard, { force: true });
    return true;
  } finally {
    if (readGuard(claim) === token) rmSync(claim, { force: true });
  }
}

/**
 * Remove `lock` when its holder has exited, or refuse when it is alive. Under the reap guard no
 * owner releases and no other reaper runs, and a new owner cannot link while the file exists, so
 * the file read here is the one removed.
 */
function reapDeadLock(lock: string, guarded: string, guardWaitMs: number): void {
  withReapGuard(lock, guarded, guardWaitMs, () => {
    const content = readIfPresent(lock);
    // Released since our attempt: the caller takes it again.
    if (content === undefined) return;
    const holder = parseLockPid(content);
    if (holder !== undefined && processAlive(holder)) {
      throw new WorkspaceLockedError(
        `another onboarding command (pid ${holder}) is changing ${guarded}; retry when it finishes`,
      );
    }
    rmSync(lock, { force: true });
  });
}

function parseLockPid(content: string): number | undefined {
  const holder = Number(content.split(/\s/)[0]);
  return Number.isInteger(holder) && holder > 0 ? holder : undefined;
}

function readGuard(file: string): string | 'dir' | undefined {
  try {
    return readFileSync(file, 'utf-8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'EISDIR') return 'dir';
    throw error;
  }
}

function readIfPresent(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the pid exists but belongs to another user, so it is alive.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
