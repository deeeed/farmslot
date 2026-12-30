import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, execFileSync } from 'node:child_process';

import {
  alive,
  processGroupAlive,
  processGroupId,
  type ProcessMetadataCache,
  recordedProcessGroupAlive,
} from './storage.js';

export interface ProcessIdentity {
  pid: number;
  parent: number;
  group: number;
  identity: string;
}

const columns = 'pid=,ppid=,pgid=,lstart=';
// The standalone supervisor retains its synchronous startup boundary.
// Gateway launch registration and cleanup use asynchronous censuses below.
const censusTimeoutMs = 5_000;
// The shared observer census runs off the event loop. A slow `ps` on a loaded
// machine is not lost ownership, so observers fail only past this deadline
// (ADR-057 Amendment 3).
const observerCensusDeadlineMs = 30_000;
// One load spike can outlast even that deadline, and the next `ps` still shows the same processes.
// Observers fail once this many deadlines pass in a row without an answer.
const observerCensusMissLimit = 2;
// Launch and stop take fresh snapshots. Background observers
// share one census per second instead of spawning a full ps every 100 ms.
const observerCensusIntervalMs = 1_000;
function parseProcesses(output: string): Map<number, ProcessIdentity> {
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
const launchCensusOptions = {
  maxBuffer: 16 * 1024 * 1024,
  timeout: censusTimeoutMs,
  killSignal: 'SIGKILL' as const,
};
function missingProcess(
  pid: number | undefined,
  status: string | number | null | undefined,
): boolean {
  if (pid === undefined || status !== 1) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
    throw error;
  }
}
/**
 * `ps` was killed before it answered: its timeout sends SIGKILL, as does macOS under memory
 * pressure. That says nothing about ownership, unlike a `ps` that ran and reported an error.
 */
function censusKilled(error: unknown): boolean {
  const { code, signal } = error as { code?: unknown; signal?: unknown };
  return signal === 'SIGKILL' && (code === null || code === undefined);
}
/** Reads once more after a killed `ps`. A second kill, or any other error, is the caller's. */
async function retryKilledCensus<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!censusKilled(error)) throw error;
    return read();
  }
}
function processes(pid?: number): Map<number, ProcessIdentity> {
  // OS process metadata only. Never inspect native stdout or process environments.
  // Start metadata survives exec and process-title changes, unlike command text.
  let output: string;
  try {
    output = execFileSync('ps', processArguments(pid), {
      ...launchCensusOptions,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    if (missingProcess(pid, (error as { status?: number }).status)) return new Map();
    throw error;
  }
  return parseProcesses(output);
}
function processArguments(pid?: number): string[] {
  return pid === undefined ? ['-axo', columns] : ['-p', String(pid), '-o', columns];
}

/** The embedding host measures its own async launch reads without changing native policy. */
export type NativeProcessCensusMeasure = (
  operation: () => Promise<Map<number, ProcessIdentity>>,
) => Promise<Map<number, ProcessIdentity>>;
const censusMeasure = new AsyncLocalStorage<NativeProcessCensusMeasure>();
export function withNativeProcessCensusMeasure<T>(
  measure: NativeProcessCensusMeasure,
  operation: () => T,
): T {
  return censusMeasure.run(measure, operation);
}

/** `processes` off the event loop, with the same answers and errors. */
function processesAsync(pid?: number): Promise<Map<number, ProcessIdentity>> {
  const run = () =>
    new Promise<Map<number, ProcessIdentity>>((resolve, reject) => {
      let bytes = 0;
      let overran = false;
      const child = execFile(
        'ps',
        processArguments(pid),
        { ...launchCensusOptions, encoding: 'buffer' },
        (error, output) => {
          if (overran)
            return reject(
              Object.assign(new Error('Native process census output exceeded its limit'), {
                code: 'ENOBUFS',
              }),
            );
          if (!error) return resolve(parseProcesses(output.toString('utf8')));
          try {
            if (missingProcess(pid, error.code)) resolve(new Map());
            else reject(error);
          } catch (probeError) {
            reject(probeError);
          }
        },
      );
      // execFileSync caps stdout and stderr together; execFile otherwise caps each separately.
      const count = (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes <= launchCensusOptions.maxBuffer || overran) return;
        overran = true;
        child.kill('SIGKILL');
      };
      child.stdout?.on('data', count);
      child.stderr?.on('data', count);
    });
  return censusMeasure.getStore()?.(run) ?? run();
}

/** Shared OS census for stopped-host reconciliation; failed reads remain unknown. */
export function readNativeProcessSnapshot(): Map<number, ProcessIdentity> {
  return processes();
}

const cleanupCensusWaiters: Array<() => void> = [];
let cleanupCensuses = 0;
async function cleanupProcesses(pids?: number[]): Promise<Map<number, ProcessIdentity>> {
  const deadline = Date.now() + censusTimeoutMs;
  await new Promise<void>((resolve, reject) => {
    const start = () => {
      clearTimeout(timer);
      cleanupCensuses++;
      resolve();
    };
    const timer = setTimeout(() => {
      const index = cleanupCensusWaiters.indexOf(start);
      if (index >= 0) cleanupCensusWaiters.splice(index, 1);
      reject(new Error('Native cleanup process census exceeded its deadline'));
    }, censusTimeoutMs);
    if (cleanupCensuses < 4) start();
    else cleanupCensusWaiters.push(start);
  });
  try {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new Error('Native cleanup process census exceeded its deadline');
    return await new Promise((resolve, reject) => {
      execFile(
        'ps',
        pids ? ['-p', pids.join(','), '-o', columns] : ['-axo', columns],
        { encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 },
        (error, output) => {
          if (!error) resolve(parseProcesses(output));
          else {
            try {
              // A targeted `ps -p` exits 1 when any named PID is gone, still printing the rest.
              // Keep the printed rows when every PID missing from them is really gone.
              const printed = error.code === 1 && pids ? parseProcesses(output) : undefined;
              if (printed && pids!.every((pid) => printed.has(pid) || !alive(pid)))
                resolve(printed);
              else reject(error);
            } catch (probeError) {
              reject(probeError);
            }
          }
        },
      );
    });
  } finally {
    cleanupCensuses--;
    cleanupCensusWaiters.shift()?.();
  }
}

type Observer = { apply(snapshot: Map<number, ProcessIdentity>): void; failed(error: Error): void };
const observers = new Map<symbol, Observer>();
let censusTimer: NodeJS.Timeout | undefined;
let scanning = false;
let stalledCensus: Error | undefined;
let missedCensuses = 0;
/** Counts a census that got no answer; true once observers must fail. */
function censusMissed(): boolean {
  missedCensuses++;
  return missedCensuses >= observerCensusMissLimit;
}
function scheduleCensus(): void {
  if (!observers.size || censusTimer || scanning) return;
  censusTimer = setTimeout(() => {
    censusTimer = undefined;
    scanning = true;
    const participants = [...observers.entries()];
    let expired = false;
    let deadline: NodeJS.Timeout | undefined;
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
        if (expired) {
          // A late callback cannot rehabilitate the snapshot that missed its deadline.
          scheduleCensus();
          return;
        }
        if (error && censusKilled(error) && !censusMissed()) {
          // Tolerated: every tree keeps its last observation, and the next census decides.
          scheduleCensus();
          return;
        }
        if (!error) missedCensuses = 0;
        const snapshot = error ? undefined : parseProcesses(output);
        for (const [token, observer] of participants) {
          // A scan started before registration or disposal cannot update that tree.
          if (observers.get(token) !== observer) continue;
          if (error) observer.failed(error);
          else {
            try {
              observer.apply(snapshot!);
            } catch (observationError) {
              // Journal failures stop this owner through its failure path.
              // They must not escape the census callback or starve other trees.
              observer.failed(
                observationError instanceof Error
                  ? observationError
                  : new Error(String(observationError)),
              );
            }
          }
        }
        scheduleCensus();
      },
    );
    const expire = () => {
      expired = true;
      child.kill('SIGKILL');
      if (!censusMissed()) {
        // Tolerated: the next census decides once this child exits. A child that survives
        // SIGKILL for another deadline is the second miss.
        deadline = setTimeout(expire, observerCensusDeadlineMs);
        deadline.unref();
        return;
      }
      stalledCensus = new Error('Native process census exceeded its deadline');
      // execFile's timeout waits for child/pipe closure before its callback. Fail
      // ownership observation now, keeping this scan reserved until it really exits.
      for (const observer of [...observers.values()]) observer.failed(stalledCensus);
    };
    deadline = setTimeout(expire, observerCensusDeadlineMs);
    deadline.unref();
  }, observerCensusIntervalMs);
  censusTimer.unref();
}
function signal(
  identity: ProcessIdentity,
  kind: NodeJS.Signals,
  snapshot: Map<number, ProcessIdentity>,
): void {
  const current = snapshot.get(identity.pid);
  if (!current || current.identity !== identity.identity) return;
  try {
    process.kill(identity.pid, kind);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}
/** Tracks detached descendants while their ancestry is still observable. */
export class NativeProcessTree {
  private owned = new Map<number, ProcessIdentity>();
  private readonly detachedGroups = new Map<number, string | undefined>();
  private readonly rootIdentity: string;
  private readonly rootObservation: ProcessIdentity;
  /**
   * `gated`: the root is still held at its launch gate and cannot have started anything, so it is
   * its whole tree and only that one process is read. A full census blocks the caller's event loop
   * for as long as `ps` walks every process on the host (hundreds of milliseconds under load); the
   * shared async census adds descendants once the gate opens.
   */
  constructor(
    private readonly root: number,
    {
      gated = false,
      snapshot = processes(gated ? root : undefined),
    }: { gated?: boolean; snapshot?: Map<number, ProcessIdentity> } = {},
  ) {
    const observation = snapshot.get(root);
    if (!observation?.identity) throw new Error('Native process identity is unavailable');
    this.rootIdentity = observation.identity;
    this.rootObservation = { ...observation };
    // A gated census reads only the root: it cannot show which groups died out.
    this.applySnapshot(snapshot, { complete: !gated });
  }
  /** The constructor's census off the caller's event loop: for callers that can await it. */
  static async create(
    root: number,
    { gated = false }: { gated?: boolean } = {},
  ): Promise<NativeProcessTree> {
    return new NativeProcessTree(root, {
      gated,
      snapshot: gated
        ? await processesAsync(root)
        : await retryKilledCensus(() => processesAsync()),
    });
  }
  async capture(): Promise<Map<number, ProcessIdentity>> {
    const snapshot = await retryKilledCensus(() => cleanupProcesses());
    this.applySnapshot(snapshot);
    return snapshot;
  }
  observe(
    failed: (error: Error) => void,
    observed?: (snapshot: ProcessIdentity[]) => void,
  ): () => void {
    const token = Symbol('native-process-census');
    observers.set(token, {
      apply: (snapshot) => {
        this.applySnapshot(snapshot);
        observed?.(this.snapshot());
      },
      failed,
    });
    if (stalledCensus) {
      const error = stalledCensus;
      queueMicrotask(() => {
        if (observers.has(token)) failed(error);
      });
    }
    scheduleCensus();
    return () => {
      observers.delete(token);
      if (!observers.size) {
        clearTimeout(censusTimer);
        censusTimer = undefined;
        // Later observers start their own run of misses.
        missedCensuses = 0;
      }
    };
  }
  private applySnapshot(
    snapshot: Map<number, ProcessIdentity>,
    { complete = true }: { complete?: boolean } = {},
  ): void {
    const root = snapshot.get(this.root);
    if (root?.identity === this.rootIdentity) {
      this.owned.set(root.pid, root);
    }
    for (const [pid, identity] of this.owned) {
      const current = snapshot.get(pid);
      if (current?.identity === identity.identity) this.owned.set(pid, current);
      else this.owned.delete(pid);
    }
    // A current, known member proves this is still the original runner group.
    const ownsGroup = [...this.owned.values()].some((entry) => entry.group === this.root);
    if (ownsGroup) {
      for (const entry of snapshot.values()) {
        if (entry.group === this.root) this.owned.set(entry.pid, entry);
      }
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const entry of snapshot.values()) {
        if (!this.owned.has(entry.pid) && this.owned.has(entry.parent)) {
          this.owned.set(entry.pid, entry);
          changed = true;
        }
      }
    }
    // Any owned member can establish a detached group. Keep the leader's birth
    // identity when available, even after all observed members exit or reparent.
    for (const { group } of this.owned.values()) {
      if (group === this.root) continue;
      const leader = snapshot.get(group);
      if (leader?.group === group) this.detachedGroups.set(group, leader.identity);
      else if (!this.detachedGroups.has(group)) this.detachedGroups.set(group, undefined);
    }
    // The kernel never reuses a group ID while a member exists. Once a full census shows a group
    // empty it is gone for good, and a later group with that ID belongs to someone else.
    if (complete) {
      const live = new Set([...snapshot.values()].map(({ group }) => group));
      for (const group of this.detachedGroups.keys())
        if (!live.has(group)) this.detachedGroups.delete(group);
    }
  }
  /** Last observed identities remain useful when a later census cannot be read. */
  snapshot(): ProcessIdentity[] {
    const observations = [...this.owned.values()];
    // Keep cleanup provenance after exit; only the live map authorizes signals.
    if (this.owned.get(this.root)?.identity !== this.rootIdentity)
      observations.unshift(this.rootObservation);
    return observations.map((identity) => ({ ...identity }));
  }
  /**
   * Freeze observed owners before the final ancestry scan, preventing new child launches. With
   * detached groups, members of the worker's own detached groups are frozen and killed too: a dev
   * server the worker started keeps spawning after its launcher exits, unobserved.
   */
  async stop({ includeDetachedGroups = false } = {}): Promise<void> {
    const snapshot = await this.capture();
    const errors: unknown[] = [];
    const attempt = (operation: () => void) => {
      try {
        operation();
      } catch (error) {
        // Continue trying the other owned processes, but never claim successful cleanup.
        errors.push(error);
      }
    };
    for (const entry of this.owned.values()) attempt(() => signal(entry, 'SIGSTOP', snapshot));
    const stoppedDetached = includeDetachedGroups ? this.detachedMembers(snapshot) : [];
    for (const entry of stoppedDetached) attempt(() => signal(entry, 'SIGSTOP', snapshot));
    let frozen: Map<number, ProcessIdentity>;
    let complete = true;
    try {
      frozen = await this.capture();
    } catch (error) {
      // A full census failure must not abandon the independently known stopped owners, nor the
      // detached members already stopped: left stopped, they would hold their ports.
      errors.push(error);
      try {
        frozen = await cleanupProcesses([
          ...this.owned.keys(),
          ...stoppedDetached.map(({ pid }) => pid),
        ]);
      } catch (fallbackError) {
        throw new AggregateError(
          [...errors, fallbackError],
          'Native process tree cleanup censuses failed',
        );
      }
      complete = false;
      this.applySnapshot(frozen, { complete });
    }
    attempt(() => this.stopGroup(frozen));
    for (const entry of [...this.owned.values()].reverse())
      attempt(() => signal(entry, 'SIGKILL', frozen));
    // A partial census holds no group leaders, so it cannot prove a group; kill only the members
    // already identified and stopped from the full census.
    const detached =
      includeDetachedGroups && complete
        ? [...stoppedDetached, ...this.detachedMembers(frozen)]
        : stoppedDetached;
    for (const entry of detached) attempt(() => signal(entry, 'SIGKILL', frozen));
    if (errors.length)
      throw new AggregateError(
        errors,
        `Native process tree cleanup failed: ${errors.map((error) => (error instanceof Error ? error.message : String(error))).join('; ')}`,
      );
  }
  async empty({ includeDetachedGroups = false } = {}): Promise<boolean> {
    const snapshot = await retryKilledCensus(() => cleanupProcesses());
    this.applySnapshot(snapshot);
    if (this.owned.size > 0) return false;
    return ![...snapshot.values()].some(
      ({ group }) =>
        group === this.root || (includeDetachedGroups && this.ownsDetachedGroup(group, snapshot)),
    );
  }
  /**
   * A detached group an owned member established, while it is provably the same group: its
   * recorded leader still leads it, or it has no leader. Surviving members without a leader still
   * belong to it after reparenting; a new leader proves the group ID was reused, also for a group
   * first seen without one, since a leaderless group cannot regain its leader.
   */
  private ownsDetachedGroup(group: number, snapshot: Map<number, ProcessIdentity>): boolean {
    if (group === this.root || !this.detachedGroups.has(group)) return false;
    const leader = snapshot.get(group);
    if (leader?.group !== group) return true;
    const recorded = this.detachedGroups.get(group);
    return recorded !== undefined && leader.identity === recorded;
  }
  /**
   * Whether a group the worker detached still exists: only this tree remembers one whose observed
   * members all exited. Same rules as `ownsDetachedGroup`, from probes that cost no `ps` once the
   * group is gone; an unreadable one throws or counts as alive.
   */
  detachedGroupsAlive(observations?: ProcessMetadataCache): boolean {
    return [...this.detachedGroups].some(([group, leader]) => {
      if (leader !== undefined)
        return recordedProcessGroupAlive(group, leader, undefined, observations);
      if (!processGroupAlive(group)) return false;
      return !(alive(group) && processGroupId(group, observations) === group);
    });
  }
  private detachedMembers(snapshot: Map<number, ProcessIdentity>): ProcessIdentity[] {
    return [...snapshot.values()].filter(({ group }) => this.ownsDetachedGroup(group, snapshot));
  }
  private stopGroup(snapshot: Map<number, ProcessIdentity>): void {
    const members = [...snapshot.values()].filter((entry) => entry.group === this.root);
    if (!members.length) return;
    if (!members.some((entry) => this.owned.get(entry.pid)?.identity === entry.identity))
      throw new Error('Native process group ownership could not be verified');
    try {
      process.kill(-this.root, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
  /** Graceful stop begins with the native root, retaining descendants for final cleanup. */
  async terminate(): Promise<void> {
    const snapshot = await this.capture();
    const root = this.owned.get(this.root);
    if (root) signal(root, 'SIGTERM', snapshot);
  }
}
