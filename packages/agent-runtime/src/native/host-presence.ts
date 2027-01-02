import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { NativeHostStartLimits } from './host-runtime.js';
import {
  NATIVE_HOST_REPLY_UNKNOWN,
  NATIVE_SOURCE_UNAVAILABLE,
  nativeHostUnavailableError,
} from './host-unavailable.js';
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

/** What a home's files say about its host. `none` for a home that never had one; `changing` while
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

export function assertHostExecutionNode(host: HostIdentity, executionNodeId: string): void {
  if ((host.executionNodeId ?? 'local') !== executionNodeId)
    throw new Error('Native state directory belongs to another execution node');
}

function stopFailed(root: string): boolean {
  const cleanupFile = join(root, 'cleanup.json');
  if (!existsSync(cleanupFile)) return false;
  const cleanup = readJson<{ state: string; hostPid?: number }>(cleanupFile);
  if (cleanup.state !== 'unknown') return false;
  const workerFile = join(root, 'worker.json');
  return !existsSync(workerFile) || readJson<RecordedProcess>(workerFile).pid === cleanup.hostPid;
}

function supervisorStarting(root: string, pid: number): boolean {
  const ownerFile = join(root, 'lock', 'owner.json');
  if (!existsSync(ownerFile)) return false;
  return readJson<RecordedProcess>(ownerFile).pid === pid && !stopFailed(root);
}

/**
 * The host.json host while its PID runs: `ready` once it accepts requests, else `starting`
 * while the supervisor that wrote it still runs with its recorded start identity and has not
 * failed a stop. A bare PID can belong to another process after a reboot or a kill.
 */
export function readRecordedHost(
  root: string,
  executionNodeId: string,
  confirmed: ConfirmedProcesses,
): { host: HostIdentity; ready: boolean; starting: boolean } | undefined {
  const file = join(root, 'host.json');
  if (!existsSync(file)) return undefined;
  const host = readJson<HostIdentity>(file);
  assertHostExecutionNode(host, executionNodeId);
  if (!supervisorAlive(root, host.pid, confirmed)) return undefined;
  const ready = existsSync(join(root, 'ready.json')) && existsSync(host.socket);
  return { host, ready, starting: !ready && supervisorStarting(root, host.pid) };
}

/** Read a ready, alive host identity for passive metadata inspection without leaking secrets. */
export function readReadyHostMetadata(
  root: string,
  executionNodeId: string,
  confirmed: ConfirmedProcesses,
): HostIdentity | undefined {
  const file = join(root, 'host.json');
  if (!existsSync(file) || !existsSync(join(root, 'ready.json'))) return undefined;
  try {
    const host = readJson<HostIdentity>(file);
    assertHostExecutionNode(host, executionNodeId);
    return existsSync(host.socket) && supervisorAlive(root, host.pid, confirmed) ? host : undefined;
  } catch {
    throw Object.assign(new Error('Native host metadata is unavailable'), {
      code: 'NATIVE_SOURCE_UNAVAILABLE',
    });
  }
}

/**
 * Wait until a recorded supervisor publishes readiness, or fail once no live supervisor
 * is making progress.
 */
export async function waitForHostReady(
  root: string,
  limits: NativeHostStartLimits,
  readRecorded: () => { host: HostIdentity; ready: boolean; starting: boolean } | undefined,
  own: { failed: () => boolean } | undefined,
  deadline: number,
): Promise<HostIdentity> {
  const { noProgressMs, progressMs } = limits;
  const started = Date.now();
  let nextProgress = started + progressMs;
  while (Date.now() < deadline) {
    if (own?.failed()) break;
    const current = readRecorded();
    if (current?.ready) return current.host;
    const starting = current?.starting === true;
    if (!starting && (!own || Date.now() - started >= noProgressMs)) break;
    if (starting && current && Date.now() >= nextProgress) {
      nextProgress += progressMs;
      console.warn(
        `Waiting for native host supervisor ${current.host.pid} to become ready (${Math.round((Date.now() - started) / 1000)}s; see ${join(root, 'host.log')})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw nativeHostUnavailableError(join(root, 'host.log'));
}
