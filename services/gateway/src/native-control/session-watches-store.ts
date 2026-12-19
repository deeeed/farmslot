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

export interface StoredSessionWatch extends NativeSessionWatch {
  ownerPrincipalId: string;
  pendingWake?: PendingWatchWake;
}

interface WatchFile {
  version: 1;
  watches: StoredSessionWatch[];
}

/** Ended watches kept per session for the inspector; older ones are dropped on write. */
export const ENDED_WATCHES_KEPT_PER_SESSION = 20;

export function defaultSessionWatchesFile(): string {
  if (isGatewayTestProcess(process.env, process.argv))
    return path.join(isolatedTestPath('farmslot-native-session-watches'), 'watches.json');
  // Beside the native host state, never inside it: the host owns state/native-sessions.
  const { nativeSessions } = currentFarmPaths('gateway').state;
  return path.join(path.dirname(nativeSessions), 'native-session-watches.json');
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

  put(watch: StoredSessionWatch): void {
    this.watches.set(watch.id, watch);
  }

  remove(id: string): void {
    this.watches.delete(id);
  }

  /** Persist the current set; writes are serialized so the file always holds the latest set. */
  flush(): Promise<void> {
    this.pruneEnded();
    const snapshot: WatchFile = { version: 1, watches: this.all() };
    const write = this.writes.then(() => writeAtomicJSON(this.file, snapshot));
    // The chain only orders writes; each caller awaits and handles its own write's failure.
    this.writes = Promise.allSettled([write]).then(() => undefined);
    return write;
  }

  private pruneEnded(): void {
    const ended = new Map<string, StoredSessionWatch[]>();
    for (const watch of this.watches.values()) {
      if (watch.state === 'active' || watch.pendingWake) continue;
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
