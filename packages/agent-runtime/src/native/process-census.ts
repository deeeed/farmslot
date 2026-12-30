import { execFile } from 'node:child_process';

import type { ProcessIdentity } from './process-tree.js';

export const columns = 'pid=,ppid=,pgid=,lstart=';
// The shared observer census runs off the event loop. A slow `ps` on a loaded
// machine is not lost ownership, so a census is missed only past this deadline
// (ADR-057 Amendment 3).
const observerCensusDeadlineMs = 30_000;
// One load spike can outlast even that deadline, and the next `ps` still shows the same
// processes. An observer fails once it misses this many censuses in a row.
const observerCensusMissLimit = 2;
// Launch and stop take fresh snapshots. Background observers
// share one census per second instead of spawning a full ps every 100 ms.
const observerCensusIntervalMs = 1_000;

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
  failed(error: Error): void;
}
type Registration = { observer: CensusObserver; misses: number };
const registrations = new Set<Registration>();
let censusTimer: NodeJS.Timeout | undefined;
let scanning = false;
let stalledCensus: Error | undefined;

/** No answer: each owner keeps its last observation until it misses its limit. */
function missed(participants: Registration[], error: Error): void {
  for (const registration of participants) {
    if (!registrations.has(registration)) continue;
    registration.misses++;
    if (registration.misses >= observerCensusMissLimit) registration.observer.failed(error);
  }
}

function answered(participants: Registration[], snapshot: Map<number, ProcessIdentity>): void {
  for (const registration of participants) {
    // A scan started before registration or disposal cannot update that tree.
    if (!registrations.has(registration)) continue;
    registration.misses = 0;
    try {
      registration.observer.apply(snapshot);
    } catch (error) {
      // Journal failures stop this owner through its failure path.
      // They must not escape the census callback or starve other trees.
      registration.observer.failed(error instanceof Error ? error : new Error(String(error)));
    }
  }
}

function runCensus(): void {
  scanning = true;
  const participants = [...registrations];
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
      stalledCensus = undefined;
      // A late callback cannot rehabilitate the snapshot that missed its deadline.
      if (!expired) {
        if (!error) answered(participants, parseProcesses(output));
        else if (censusKilled(error)) missed(participants, error);
        else
          for (const registration of participants)
            if (registrations.has(registration)) registration.observer.failed(error);
      }
      scheduleCensus();
    },
  );
  // execFile's timeout waits for child/pipe closure before its callback. Count the
  // miss now, keeping this scan reserved until the child really exits.
  const expire = () => {
    const error = new Error('Native process census exceeded its deadline');
    child.kill('SIGKILL');
    if (!expired) {
      expired = true;
      deadline = setTimeout(expire, observerCensusDeadlineMs);
      deadline.unref();
      missed(participants, error);
      return;
    }
    // The child outlived SIGKILL for a whole deadline: no census can answer anyone.
    stalledCensus = error;
    for (const { observer } of [...registrations]) observer.failed(error);
  };
  let deadline = setTimeout(expire, observerCensusDeadlineMs);
  deadline.unref();
}

function scheduleCensus(): void {
  if (!registrations.size || censusTimer || scanning) return;
  censusTimer = setTimeout(() => {
    censusTimer = undefined;
    runCensus();
  }, observerCensusIntervalMs);
  censusTimer.unref();
}

/** Joins the shared census; the result leaves it. */
export function observeCensus(observer: CensusObserver): () => void {
  const registration: Registration = { observer, misses: 0 };
  registrations.add(registration);
  if (stalledCensus) {
    const error = stalledCensus;
    queueMicrotask(() => {
      if (registrations.has(registration)) observer.failed(error);
    });
  }
  scheduleCensus();
  return () => {
    registrations.delete(registration);
    if (!registrations.size) {
      clearTimeout(censusTimer);
      censusTimer = undefined;
    }
  };
}
