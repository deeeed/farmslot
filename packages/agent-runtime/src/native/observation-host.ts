import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { HostIdentity } from './ipc.js';
import { NativeSourceUnavailable } from './source-receipt.js';
import { alive, readJsonAsync } from './storage.js';

/** The directory itself, or its closest ancestor that exists and so can be watched. */
export function nearestDirectory(path: string): string {
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) throw new NativeSourceUnavailable();
    current = parent;
  }
  return current;
}

export async function statIfPresent(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    // Missing host/session directories are an observed source state, not an I/O failure.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function isCleanlyRetiredHost(root: string, identity: HostIdentity): Promise<boolean> {
  if (alive(identity.pid)) return false;
  if (await statIfPresent(join(root, 'lock'))) return false;
  if (await statIfPresent(join(root, 'ready.json'))) return false;
  if (!(await statIfPresent(join(root, 'worker.json')))) return false;
  if (!(await statIfPresent(join(root, 'cleanup.json')))) return false;
  const worker = await readJsonAsync<{ pid: number }>(join(root, 'worker.json'));
  if (alive(worker.pid)) return false;
  const cleanup = await readJsonAsync<{
    hostPid?: number;
    state?: string;
    error?: string;
    recoveryReceipt?: string;
  }>(join(root, 'cleanup.json'));
  return (
    cleanup.state === 'complete' &&
    cleanup.hostPid === worker.pid &&
    !cleanup.error &&
    !cleanup.recoveryReceipt
  );
}

/**
 * Inspect `host.json` under an observed native root.
 * Returns `'absent'` when no host is running (including a cleanly retired older host),
 * or a stable hash of `[identity, worker.pid]` for a ready host.
 */
export async function scanObservedHost(
  root: string,
  executionNodeId: string,
  unavailable: (reason: string) => Error,
): Promise<string> {
  if (!(await statIfPresent(join(root, 'host.json')))) return 'absent';
  const identity = await readJsonAsync<HostIdentity>(join(root, 'host.json'));
  if ((identity.executionNodeId ?? 'local') !== executionNodeId)
    throw unavailable('host-identity-invalid');
  // A dead supervisor's files (a reboot) are an invalid host, not a read failure — except when
  // an older supervisor completed clean retirement and exited with lock/ready removed.
  if (!alive(identity.pid)) {
    if (await isCleanlyRetiredHost(root, identity)) return 'absent';
    throw unavailable('host-identity-invalid');
  }
  if (
    !(await statIfPresent(join(root, 'worker.json'))) ||
    !(await statIfPresent(join(root, 'ready.json')))
  )
    throw unavailable('host-not-ready');
  const worker = await readJsonAsync<{ pid: number }>(join(root, 'worker.json'));
  const ready = await readJsonAsync<{ pid: number }>(join(root, 'ready.json'));
  const socket = await statIfPresent(identity.socket);
  if (
    // host.json identifies the supervisor; readiness belongs to its registered child.
    ready.pid !== worker.pid ||
    !alive(identity.pid) ||
    !alive(worker.pid) ||
    !socket?.isSocket()
  )
    throw unavailable('host-identity-invalid');
  return createHash('sha256')
    .update(JSON.stringify([identity, worker.pid]))
    .digest('hex');
}
