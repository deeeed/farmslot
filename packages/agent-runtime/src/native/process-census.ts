import { execFile } from 'node:child_process';

import type { ProcessIdentity } from './process-tree.js';

export const columns = 'pid=,ppid=,pgid=,lstart=';
// The shared observer census runs off the event loop. A slow `ps` on a loaded
// machine is not lost ownership: past this deadline the census is missed, and
// observers keep their last observation until a later one answers.
export const observerCensusDeadlineMs = 30_000;
// Launch and stop take fresh snapshots. Background observers
// share one census per second instead of spawning a full ps every 100 ms.
export const observerCensusIntervalMs = 1_000;
// A census at least this slow, or a missed one, backs the interval off up to the maximum.
export const observerCensusSlowMs = 1_000;
export const observerCensusMaxIntervalMs = 30_000;

/** The wait before the next census. One quick answer returns to the normal interval. */
export function nextCensusInterval(
  intervalMs: number,
  census: { answered: boolean; elapsedMs: number },
): number {
  if (census.answered && census.elapsedMs < observerCensusSlowMs) return observerCensusIntervalMs;
  return Math.min(observerCensusMaxIntervalMs, Math.max(intervalMs * 2, census.elapsedMs));
}

export function parseProcesses(output: string): Map<number, ProcessIdentity> {
  const result = new Map<number, ProcessIdentity>();
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (match)
      result.set(Number(match[1]), {
        pid: Number(match[1]),
        parent: Number(match[2]),
        group: Number(match[3]),
        identity: match[4]!,
      });
  }
  return result;
}
export /**
 * `ps` was killed before it answered: its timeout sends SIGKILL, as does macOS under memory
 * pressure. That says nothing about ownership, unlike a `ps` that ran and reported an error.
 */
function censusKilled(error: unknown): boolean {
  const { code, signal } = error as { code?: unknown; signal?: unknown };
  return signal === 'SIGKILL' && (code === null || code === undefined);
}

interface CensusObserver {
  apply(snapshot: Map<number, ProcessIdentity>): void;
  /** `ps` reported an error, or `apply` threw. A census that is only slow or killed never fails. */
  failed(error: Error): void;
}
const observers = new Set<CensusObserver>();
let censusTimer: NodeJS.Timeout | undefined;
let scanning = false;
let intervalMs = observerCensusIntervalMs;
let misses = 0;

function warn(message: string): void {
  process.stderr.write(
    `${new Date().toISOString()} Native process census (pid ${process.pid}) ${message}\n`,
  );
}

/** Backs off from a census that was slow, and back to normal after a quick one. */
function paced(elapsedMs: number): void {
  const next = nextCensusInterval(intervalMs, { answered: true, elapsedMs });
  if (misses) warn(`recovered after ${misses} missed`);
  else if (next > observerCensusIntervalMs && intervalMs === observerCensusIntervalMs)
    warn(`degraded: ps took ${Math.round(elapsedMs)} ms, so censuses run less often`);
  else if (next < intervalMs) warn('recovered: ps answers quickly again');
  misses = 0;
  intervalMs = next;
}

/** No answer: every owner keeps its last observation, and its own stop still reads afresh. */
function missed(reason: string): void {
  misses++;
  warn(`degraded: ${reason}; missed ${misses} in a row, keeping the last observation`);
}

function answered(participants: CensusObserver[], snapshot: Map<number, ProcessIdentity>): void {
  for (const observer of participants) {
    // A scan started before registration or disposal cannot update that tree.
    if (!observers.has(observer)) continue;
    try {
      observer.apply(snapshot);
    } catch (error) {
      // Journal failures stop this owner through its failure path.
      // They must not escape the census callback or starve other trees.
      observer.failed(error instanceof Error ? error : new Error(String(error)));
    }
  }
}

function runCensus(): void {
  scanning = true;
  const participants = [...observers];
  const owned = () => participants.some((observer) => observers.has(observer));
  const startedAt = performance.now();
  let expired = false;
  const child = execFile(
    'ps',
    ['-axo', columns],
    {
      encoding: 'utf8',
      timeout: observerCensusDeadlineMs,
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
    },
    (error, output) => {
      clearTimeout(deadline);
      scanning = false;
      // A scan whose owners all left says nothing to the ones that joined since.
      if (owned()) {
        const elapsedMs = performance.now() - startedAt;
        const killed = !expired && error !== null && censusKilled(error);
        if (killed) missed('ps was killed before it answered');
        // A late callback cannot rehabilitate the snapshot that missed its deadline.
        if (expired || killed)
          intervalMs = nextCensusInterval(intervalMs, { answered: false, elapsedMs });
        else if (!error) {
          paced(elapsedMs);
          answered(participants, parseProcesses(output));
        } else
          for (const observer of participants) if (observers.has(observer)) observer.failed(error);
      }
      scheduleCensus();
    },
  );
  // execFile's timeout waits for child/pipe closure before its callback. Count the miss now,
  // keeping this scan reserved until the child really exits: a `ps` stuck in the kernel must
  // not be joined by more of them. Observation resumes once it closes.
  const expire = () => {
    child.kill('SIGKILL');
    // One that outlives its kill holds up whoever is waiting now, not only its own owners.
    if (expired && observers.size) missed('ps has not exited after SIGKILL');
    else if (!expired && owned()) missed(`ps exceeded ${observerCensusDeadlineMs} ms`);
    expired = true;
    deadline = setTimeout(expire, observerCensusDeadlineMs);
    deadline.unref();
  };
  let deadline = setTimeout(expire, observerCensusDeadlineMs);
  deadline.unref();
}

function scheduleCensus(): void {
  if (!observers.size || censusTimer || scanning) return;
  censusTimer = setTimeout(() => {
    censusTimer = undefined;
    runCensus();
  }, intervalMs);
  censusTimer.unref();
}

/** Joins the shared census; the result leaves it. */
export function observeCensus(observer: CensusObserver): () => void {
  observers.add(observer);
  scheduleCensus();
  return () => {
    observers.delete(observer);
    if (observers.size) return;
    clearTimeout(censusTimer);
    censusTimer = undefined;
    // The next owner may come long after the load that slowed this one's census.
    intervalMs = observerCensusIntervalMs;
    misses = 0;
  };
}
