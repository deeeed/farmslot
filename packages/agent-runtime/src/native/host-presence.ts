import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { NATIVE_HOST_REPLY_UNKNOWN, NATIVE_SOURCE_UNAVAILABLE } from './host-unavailable.js';
import type { HostIdentity } from './ipc.js';
import { alive, readJson, type RecordedProcess, recordedProcessAlive } from './storage.js';

function readIfPresent<T>(file: string): T | undefined {
  try {
    return readJson<T>(file);
  } catch (error) {
    // A stopping or starting supervisor removes and writes these files: absence is a state here.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Processes found to be the recorded ones, so that repeated checks of one start no `ps`. Its PID
 * may have another process by the next check; a lost connection clears this (`connectionLost`).
 */
export type ConfirmedProcesses = Set<string>;

function confirmedAlive(recorded: RecordedProcess, confirmed: ConfirmedProcesses): boolean {
  const key = `${recorded.pid}:${recorded.identity ?? ''}`;
  if (!alive(recorded.pid)) {
    confirmed.delete(key);
    return false;
  }
  if (confirmed.has(key)) return true;
  if (!recordedProcessAlive(recorded)) return false;
  confirmed.add(key);
  return true;
}

/**
 * Whether the supervisor that wrote host.json still runs. Its files survive a kill or a reboot,
 * and its PID may belong to another process by then; the lock records when it started.
 */
export function supervisorAlive(root: string, pid: number, confirmed: ConfirmedProcesses): boolean {
  if (!alive(pid)) return false;
  const owner = readIfPresent<RecordedProcess>(join(root, 'lock', 'owner.json'));
  return owner?.pid === pid ? confirmedAlive(owner, confirmed) : true;
}

/** Whether these files still describe `host`, or any host when none is given, as ready and alive. */
function hostRuns(root: string, confirmed: ConfirmedProcesses, host?: HostIdentity): boolean {
  const recorded = readIfPresent<HostIdentity>(join(root, 'host.json'));
  return (
    !!recorded &&
    (!host || recorded.token === host.token) &&
    existsSync(join(root, 'ready.json')) &&
    existsSync(recorded.socket) &&
    supervisorAlive(root, recorded.pid, confirmed)
  );
}

const LOST_CONNECTION = new Set<unknown>([
  NATIVE_HOST_REPLY_UNKNOWN,
  NATIVE_SOURCE_UNAVAILABLE,
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOENT',
  'EPIPE',
]);
/** Whether `error` is a lost connection, not an answer; its host then has to be confirmed again. */
export function connectionLost(error: unknown, confirmed: ConfirmedProcesses): boolean {
  const lost = error instanceof Error && 'code' in error && LOST_CONNECTION.has(error.code);
  if (lost) confirmed.clear();
  return lost;
}
/** How long a host that was killed can still look alive. */
const DYING_MS = 1_000;

/**
 * Whether a read failed because `host` went away, or because there was none, so that it can be
 * sent to the next host. Not for a mutation: a lost reply does not say whether it was made.
 */
export async function lostWithHost(
  error: unknown,
  { root, confirmed }: { root: string; confirmed: ConfirmedProcesses },
  host: HostIdentity | undefined,
): Promise<boolean> {
  if (!connectionLost(error, confirmed)) return false;
  const deadline = Date.now() + DYING_MS;
  // Its own confirmation: the shared one must not keep a supervisor that may be ending.
  const dying: ConfirmedProcesses = new Set();
  while (host && hostRuns(root, dying, host)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return true;
}

/**
 * What a home's files say about its host. `none` for a home that never had one; `changing` while
 * a supervisor that still owns the home starts its host, or stops it; `gone` once no supervisor
 * does, whatever stopped it.
 */
export function nativeHostPresence(
  root: string,
  confirmed: ConfirmedProcesses = new Set(),
): 'none' | 'running' | 'changing' | 'gone' {
  // The first supervisor start creates the log, and nothing removes it.
  if (!existsSync(join(root, 'host.log'))) return 'none';
  if (hostRuns(root, confirmed)) return 'running';
  const owner = readIfPresent<RecordedProcess>(join(root, 'lock', 'owner.json'));
  return owner && confirmedAlive(owner, confirmed) ? 'changing' : 'gone';
}
