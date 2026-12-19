// Durable record of gateway-owned session watches: one JSON file, replaced atomically per change.
import { readFileSync } from 'node:fs';
import path from 'node:path';

import type { NativeSessionWatch } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { writeAtomicJSON } from '../core/atomic-json.js';
import { isGatewayTestProcess, isolatedTestPath } from '../core/isolated-test-path.js';

/** A wake persisted before delivery; redelivered with the same command id until confirmed. */
export interface PendingWatchWake {
  commandId: string;
  text: string;
}

/** Who created a run or PR watch; its read access is checked again before every wake. */
export interface WatchRequester {
  principalId: string;
  generation: number;
}

export interface StoredSessionWatch extends NativeSessionWatch {
  ownerPrincipalId: string;
  requestedBy?: WatchRequester;
  /** Fired wakes not yet confirmed by the host, oldest first; each keeps its own command id. */
  pendingWakes?: PendingWatchWake[];
}

/** The client view: owner, requester and undelivered wakes stay inside the gateway. */
export function publicWatch(watch: StoredSessionWatch): NativeSessionWatch {
  const { ownerPrincipalId: _owner, pendingWakes: _pending, requestedBy: _by, ...rest } = watch;
  return rest;
}

/** Ending drops the schedule and every undelivered wake, so an ended watch never wakes. */
export function endedWatch(
  watch: StoredSessionWatch,
  state: 'cancelled' | 'expired' | 'fired',
  reason: string,
  nowMs: number,
): StoredSessionWatch {
  const { nextFireAt: _next, pendingWakes: _pending, ...rest } = watch;
  return { ...rest, state, lastReason: reason, updatedAt: new Date(nowMs).toISOString() };
}

interface WatchFile {
  version: 1;
  watches: StoredSessionWatch[];
}

/** Ended watches kept per session for the inspector; older ones are dropped on write. */
export const ENDED_WATCHES_KEPT_PER_SESSION = 20;

/** Gateway state under the farm home in both layouts, never the native host's state directory. */
export function sessionWatchesFileFor(env: NodeJS.ProcessEnv): string {
  return path.join(currentFarmPaths('gateway', env).home, 'state', 'native-session-watches.json');
}

export function defaultSessionWatchesFile(): string {
  if (isGatewayTestProcess(process.env, process.argv))
    return path.join(isolatedTestPath('farmslot-native-session-watches'), 'watches.json');
  return sessionWatchesFileFor(process.env);
}

function isStoredWatch(value: unknown): value is StoredSessionWatch {
  if (!value || typeof value !== 'object') return false;
  const watch = value as Record<string, unknown>;
  return (
    typeof watch.id === 'string' &&
    typeof watch.sessionId === 'string' &&
    typeof watch.executionNodeId === 'string' &&
    typeof watch.ownerPrincipalId === 'string' &&
    typeof watch.state === 'string' &&
    typeof watch.ticks === 'number' &&
    Boolean(watch.spec && typeof watch.spec === 'object')
  );
}

function readWatchFile(file: string): StoredSessionWatch[] {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    // A first start has no file yet; any other read failure must stop the gateway loudly.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const parsed = JSON.parse(raw) as Partial<WatchFile>;
  if (parsed.version !== 1 || !Array.isArray(parsed.watches))
    throw new Error(`Unsupported session watch file ${file}`);
  return parsed.watches.filter(isStoredWatch);
}

const sessionKey = (watch: Pick<NativeSessionWatch, 'executionNodeId' | 'sessionId'>) =>
  `${watch.executionNodeId}\u0000${watch.sessionId}`;

export class SessionWatchStore {
  private readonly watches = new Map<string, StoredSessionWatch>();
  private writes: Promise<void> = Promise.resolve();

  constructor(readonly file: string) {
    for (const watch of readWatchFile(file)) this.watches.set(watch.id, watch);
  }

  all(): StoredSessionWatch[] {
    return [...this.watches.values()];
  }

  get(id: string): StoredSessionWatch | undefined {
    return this.watches.get(id);
  }

  forSession(executionNodeId: string, sessionId: string): StoredSessionWatch[] {
    const key = sessionKey({ executionNodeId, sessionId });
    return this.all().filter((watch) => sessionKey(watch) === key);
  }

  /**
   * Applies one record change and persists it under a single write lock: no other change is
   * applied, snapshotted or written until this one is on disk or fully rolled back, so a failed
   * write can never ride along in a later successful one.
   */
  commit(id: string, next: StoredSessionWatch | undefined): Promise<void> {
    const write = this.writes.then(async () => {
      const before = new Map(this.watches);
      if (next) this.watches.set(id, next);
      else this.watches.delete(id);
      this.pruneEnded();
      try {
        await writeAtomicJSON(this.file, { version: 1, watches: this.all() } satisfies WatchFile);
      } catch (error) {
        this.watches.clear();
        for (const [key, watch] of before) this.watches.set(key, watch);
        throw error;
      }
    });
    // The lock only orders commits; each caller awaits and handles its own commit's failure.
    this.writes = Promise.allSettled([write]).then(() => undefined);
    return write;
  }

  private pruneEnded(): void {
    const ended = new Map<string, StoredSessionWatch[]>();
    for (const watch of this.watches.values()) {
      if (watch.state === 'active' || watch.pendingWakes?.length) continue;
      const list = ended.get(sessionKey(watch)) ?? [];
      list.push(watch);
      ended.set(sessionKey(watch), list);
    }
    for (const list of ended.values()) {
      list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      for (const stale of list.slice(ENDED_WATCHES_KEPT_PER_SESSION)) this.watches.delete(stale.id);
    }
  }
}
