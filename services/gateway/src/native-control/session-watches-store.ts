// Durable record of gateway-owned session watches: one JSON file, replaced atomically per change.
import { readFileSync } from 'node:fs';
import path from 'node:path';

import {
  NATIVE_SESSION_WATCH_LIMITS,
  type NativeSessionWatch,
  type NormalizedNativeSessionWatchCreate,
  sameNativeSessionWatchTarget,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { writeAtomicJSON } from '../core/atomic-json.js';
import { isGatewayTestProcess, isolatedTestPath } from '../core/isolated-test-path.js';
import { GatewayMethodError } from '../core/method-error.js';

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

/** What a quota watch was armed on; any change of it ends the watch. */
export interface StoredQuotaWatch {
  accountContextId: string;
  model?: string;
  effort?: string;
  /** The newest completed command when armed: retries are counted per completed turn. */
  completedCommandId?: string;
  /** The wake the host took, while its turn has no outcome yet. */
  sentCommandId?: string;
  /** Every retry was refused. */
  stopped?: true;
}

export interface StoredSessionWatch extends NativeSessionWatch {
  ownerPrincipalId: string;
  requestedBy?: WatchRequester;
  /** Fired wakes not yet confirmed by the host, oldest first; each keeps its own command id. */
  pendingWakes?: PendingWatchWake[];
  /** Last PR signal revision woken for, by signal; saved with the wake that carries it. */
  deliveredSignals?: Record<string, string>;
  /** Observation time of the last signals woken for; an older observation is ignored. */
  signalsAt?: string;
  quota?: StoredQuotaWatch;
}

/** The client view: owner, requester, undelivered wakes and revisions stay in the gateway. */
export function publicWatch(watch: StoredSessionWatch): NativeSessionWatch {
  const {
    ownerPrincipalId: _owner,
    pendingWakes: _pending,
    requestedBy: _by,
    deliveredSignals: _delivered,
    signalsAt: _signalsAt,
    quota: _quota,
    ...rest
  } = watch;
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

/**
 * Dedup and the per-session cap for a create, read from the current records: an existing watch
 * with the same idempotency key or the same active target, else undefined. Over the cap throws.
 */
export function admitWatch(
  store: SessionWatchStore,
  owner: string,
  input: NormalizedNativeSessionWatchCreate,
): StoredSessionWatch | undefined {
  const mine = store
    .forSession(input.executionNodeId, input.sessionId)
    .filter((w) => w.ownerPrincipalId === owner);
  const existing = mine.find(
    (w) =>
      (input.idempotencyKey && w.idempotencyKey === input.idempotencyKey) ||
      (w.state === 'active' && sameNativeSessionWatchTarget(w.spec, input.spec)),
  );
  if (existing) return existing;
  const { maxActivePerSession } = NATIVE_SESSION_WATCH_LIMITS;
  if (mine.filter((w) => w.state === 'active').length >= maxActivePerSession)
    throw new GatewayMethodError(
      'NATIVE_SESSION_WATCH_LIMIT',
      `A session can hold at most ${maxActivePerSession} active watches`,
      { userAction: 'Cancel a watch with `farmslot chat unwatch <watchId>` first.' },
    );
  return undefined;
}

/** A decision taken under the write lock: an optional record change plus the caller's result. */
export interface WatchDecision<T> {
  change?: { id: string; next: StoredSessionWatch | undefined };
  result: T;
}

export class SessionWatchStore {
  private readonly watches = new Map<string, StoredSessionWatch>();
  private writes: Promise<void> = Promise.resolve();
  /** Built by the first look-up after a change. */
  private bySession?: Map<string, StoredSessionWatch[]>;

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
    this.bySession ??= this.groupBySession();
    return [...(this.bySession.get(sessionKey({ executionNodeId, sessionId })) ?? [])];
  }

  private groupBySession(): Map<string, StoredSessionWatch[]> {
    const groups = new Map<string, StoredSessionWatch[]>();
    for (const watch of this.watches.values()) {
      const group = groups.get(sessionKey(watch));
      if (group) group.push(watch);
      else groups.set(sessionKey(watch), [watch]);
    }
    return groups;
  }

  /**
   * Decides and persists under a single write lock: `decide` sees every earlier change already
   * applied, and no other change is applied, snapshotted or written until this one is on disk or
   * fully rolled back. A throw from `decide` aborts before anything changes.
   */
  transact<T>(decide: () => WatchDecision<T>): Promise<T> {
    const write = this.writes.then(async () => {
      const { change, result } = decide();
      if (!change) return result;
      const before = new Map(this.watches);
      if (change.next) this.watches.set(change.id, change.next);
      else this.watches.delete(change.id);
      this.pruneEnded();
      this.bySession = undefined;
      try {
        await writeAtomicJSON(this.file, { version: 1, watches: this.all() } satisfies WatchFile);
      } catch (error) {
        this.watches.clear();
        for (const [key, watch] of before) this.watches.set(key, watch);
        this.bySession = undefined;
        throw error;
      }
      return result;
    });
    // The lock only orders commits; each caller awaits and handles its own commit's failure.
    this.writes = Promise.allSettled([write]).then(() => undefined);
    return write;
  }

  /** One record change under the lock; `admit` runs first inside it and may refuse by throwing. */
  commit(id: string, next: StoredSessionWatch | undefined, admit?: () => void): Promise<void> {
    return this.transact(() => {
      admit?.();
      return { change: { id, next }, result: undefined };
    });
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
      // The newest quota watch holds the chat's retry count, which only a completed turn resets.
      const retries = list.find((watch) => watch.quota);
      for (const stale of list.slice(ENDED_WATCHES_KEPT_PER_SESSION))
        if (stale !== retries) this.watches.delete(stale.id);
    }
  }
}
