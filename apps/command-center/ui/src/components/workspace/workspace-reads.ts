import type { ReactiveController, ReactiveControllerHost } from 'lit';

import {
  isSupersededRead,
  resourceQuery,
  type ResourceQueryState,
  type ResourceReadMethod,
} from '@farmslot/protocol/client-cache';

import {
  getResourceCache,
  getResourceNativeOwnerId,
  getResourceWorkspaceKey,
  subscribeResourceCache,
} from '../../resource-cache.js';
import { resourcePresentationChanged } from '../../utils/resource-presentation.js';
import { isExpectedReadAbsence } from '../../utils/resource-read-status.js';

/** A replaced read has no failure to display in either workspace. */
export class WorkspaceReadCancelledError extends Error {
  constructor() {
    super('Workspace read superseded');
    this.name = 'WorkspaceReadCancelledError';
  }
}

/** An expected observation absence (such as arming watches or a retired run). */
export class WorkspaceReadUnavailableError extends Error {
  constructor(message = 'Workspace observation unavailable') {
    super(message);
    this.name = 'WorkspaceReadUnavailableError';
  }
}

/** A cancelled read or an unavailable observation is not a failure a preview reports. */
export function isSilentWorkspaceError(error: unknown): boolean {
  return (
    error instanceof WorkspaceReadCancelledError || error instanceof WorkspaceReadUnavailableError
  );
}

const NATIVE_READER_REQUIRED: ResourceQueryState<unknown> = {
  status: 'unsupported',
  error: {
    code: 'AUTH_REQUIRED',
    message: 'Native workspace requires its saved authenticated reader.',
  },
};

interface OpenRead {
  stop?: () => void;
  bind(): void;
  cancel(): void;
  retry(): Promise<unknown>;
  method: string;
  state: ResourceQueryState<unknown>;
}

/** Subscriptions only. The connection's ResourceCache/ResourceStore owns all data and retention. */
export class WorkspaceReads implements ReactiveController {
  private reads = new Map<string, OpenRead>();
  private stopOwner?: () => void;
  private generation = 0;
  private connected = false;
  private ownerKey?: string;
  constructor(
    private host: ReactiveControllerHost,
    private changed: () => void = () => {},
    private runId?: () => string | undefined,
    private retired: () => void = () => {},
  ) {
    host.addController(this);
  }
  hostConnected() {
    this.connected = true;
    this.ownerKey = getResourceWorkspaceKey();
    this.stopOwner = subscribeResourceCache(() => {
      const next = getResourceWorkspaceKey();
      if (next !== this.ownerKey) {
        this.retired();
        this.ownerKey = next;
      }
      for (const read of this.reads.values()) read.bind();
    });
    for (const read of this.reads.values()) read.bind();
  }
  hostDisconnected() {
    this.connected = false;
    this.stopOwner?.();
    this.clear();
  }
  clear() {
    this.generation++;
    for (const read of this.reads.values()) {
      read.stop?.();
      read.cancel();
    }
    this.reads.clear();
  }
  get version(): number {
    return this.generation;
  }
  get hasData(): boolean {
    return [...this.reads.values()].some((read) => read.state.data !== undefined);
  }
  owns(value: unknown): boolean {
    return (
      this.connected &&
      this.ownerKey === getResourceWorkspaceKey() &&
      [...this.reads.values()].some((read) => read.state.data === value)
    );
  }
  get ready() {
    return this.reads.size > 0 && [...this.reads.values()].every((r) => r.state.status === 'ready');
  }
  /** Every open read is either ready or in an expected observation absence. */
  get settledOrUnavailable(): boolean {
    return (
      this.reads.size > 0 &&
      [...this.reads.values()].every(
        (r) => r.state.status === 'ready' || isExpectedReadAbsence(r.state),
      )
    );
  }
  /**
   * One open read's state, named as `read` names it. Undefined when that read is not open, or the
   * view no longer belongs to the owner that opened it.
   */
  stateOf(method: string, params: unknown): ResourceQueryState<unknown> | undefined {
    if (!this.connected || this.ownerKey !== getResourceWorkspaceKey()) return undefined;
    const pinnedRun = this.runId?.();
    if (pinnedRun && params && typeof params === 'object' && Reflect.get(params, 'slotId'))
      params = { ...params, runId: pinnedRun };
    const query = resourceQuery(method as ResourceReadMethod, params, getResourceNativeOwnerId());
    return this.reads.get(query.id)?.state;
  }
  get error() {
    return (
      [...this.reads.values()].find(
        (r) => r.state.error && !isExpectedReadAbsence(r.state) && !isSupersededRead(r.state.error),
      )?.state.error?.message ?? ''
    );
  }
  /** First real read failure among open reads for `method`, or empty string. */
  errorFor(method: string): string {
    return (
      [...this.reads.values()].find(
        (r) =>
          r.method === method &&
          r.state.error &&
          !isExpectedReadAbsence(r.state) &&
          !isSupersededRead(r.state.error),
      )?.state.error?.message ?? ''
    );
  }
  get status() {
    if (this.error) return this.error;
    if (this.settledOrUnavailable || this.reads.size === 0) return '';
    return this.hasData ? 'Refreshing files…' : 'Loading files…';
  }
  drop(method: string, params: Record<string, unknown>) {
    const runId = this.runId?.();
    const query = resourceQuery(
      method as ResourceReadMethod,
      { ...params, ...(runId && params.slotId ? { runId } : {}) },
      getResourceNativeOwnerId(),
    );
    const read = this.reads.get(query.id);
    if (!read) return;
    read.stop?.();
    read.cancel();
    this.reads.delete(query.id);
    // It can have been the only read that was not ready.
    this.changed();
  }
  releaseMethods(methods: string[]) {
    for (const [id, read] of this.reads)
      if (methods.includes(read.method)) {
        read.stop?.();
        read.cancel();
        this.reads.delete(id);
      }
  }
  async retry() {
    await Promise.all(
      [...this.reads.values()].filter((read) => read.state.error).map((read) => read.retry()),
    );
  }
  /** Stops the read open under `readKey`, or, for a new key, the oldest once 200 are open. */
  private makeRoom(readKey: string): void {
    const old = this.reads.get(readKey);
    old?.stop?.();
    old?.cancel();
    // Bound active opened snapshots too; durable per-slot/run shared bounds live in ResourceStore.
    if (!old && this.reads.size >= 200) {
      const first = this.reads.keys().next().value!;
      const evicted = this.reads.get(first)!;
      evicted.stop?.();
      evicted.cancel();
      this.reads.delete(first);
    }
  }
  /**
   * Opens a read; `apply` sees every snapshot, retained ones included. The promise settles on the
   * first snapshot, or with `current`, on the outcome of a fresh fetch: neither retained bytes nor
   * a cached `ready` entry of a since-deleted file counts as a successful open.
   */
  read<T>(
    method: string,
    params: unknown,
    apply: (value: T) => void,
    { current = false }: { current?: boolean } = {},
  ): Promise<T> {
    const pinnedRun = this.runId?.();
    if (pinnedRun && params && typeof params === 'object' && Reflect.get(params, 'slotId'))
      params = { ...params, runId: pinnedRun };
    const initialReader = getResourceNativeOwnerId();
    let query =
      method.startsWith('native.') && !initialReader
        ? undefined
        : resourceQuery<T>(method as ResourceReadMethod, params, initialReader);
    let readKey = query?.id ?? `unsupported:${method}:${JSON.stringify(params)}`;
    this.makeRoom(readKey);
    const generation = this.generation;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      // A current read settles only once its own fetch has answered.
      let fetched = !current;
      const settle = (state: ResourceQueryState<T>) => {
        if (settled || !fetched) return;
        const failure = readFailure(state);
        if (state.data !== undefined && (!current || state.status === 'ready')) resolve(state.data);
        else if (failure) reject(failure);
        else return;
        settled = true;
      };
      let bindVersion = 0;
      let applied: T | undefined;
      let appliedOwner: string | undefined;
      const read: OpenRead = {
        state: { status: 'loading' },
        method,
        retry: async () => (query ? getResourceCache()?.retry(query) : undefined),
        cancel: () => {
          if (!settled) {
            settled = true;
            reject(new WorkspaceReadCancelledError());
          }
        },
        bind: () => {
          const binding = ++bindVersion;
          read.stop?.();
          const cache = getResourceCache();
          const owner = getResourceWorkspaceKey();
          const reader = getResourceNativeOwnerId();
          if (method.startsWith('native.') && !reader) {
            read.state = NATIVE_READER_REQUIRED;
            if (!settled) {
              settled = true;
              reject(new WorkspaceReadUnavailableError(read.state.error?.message));
            }
            this.changed();
            this.host.requestUpdate();
            return;
          }
          const nextQuery = resourceQuery<T>(method as ResourceReadMethod, params, reader);
          query = nextQuery;
          if (readKey !== nextQuery.id && this.reads.get(readKey) === read) {
            this.reads.delete(readKey);
            readKey = nextQuery.id;
            this.reads.set(readKey, read);
          }
          read.state = { status: 'loading' };
          if (cache && this.connected)
            read.stop = cache.observe(nextQuery, (state) => {
              if (
                binding !== bindVersion ||
                generation !== this.generation ||
                owner !== getResourceWorkspaceKey() ||
                this.reads.get(readKey) !== read
              )
                return;
              if (pinnedRun !== this.runId?.()) {
                read.state = { status: 'stale' };
                this.host.requestUpdate();
                return;
              }
              const changed = resourcePresentationChanged(state, read.state);
              read.state = state;
              if (state.data !== undefined) {
                if (applied !== state.data || appliedOwner !== owner) {
                  applied = state.data;
                  appliedOwner = owner;
                  apply(state.data);
                }
              }
              settle(state);
              if (changed) {
                this.changed();
                this.host.requestUpdate();
              }
            });
          if (cache && this.connected && !fetched)
            cache.retry(nextQuery).then(
              (state) => {
                if (binding !== bindVersion) return;
                fetched = true;
                settle(state);
              },
              (error: unknown) => {
                if (settled) return;
                settled = true;
                reject(error);
              },
            );
          this.changed();
          this.host.requestUpdate();
        },
      };
      this.reads.set(readKey, read);
      read.bind();
    });
  }
}

/** What a read that has not settled fails with for `state`, if anything. */
function readFailure(state: ResourceQueryState<unknown>): Error | undefined {
  if (isExpectedReadAbsence(state))
    return new WorkspaceReadUnavailableError(
      state.error?.message || 'Workspace observation unavailable',
    );
  // The code travels with the message: a preview names a NOT_FOUND file plainly.
  if (state.error && !isSupersededRead(state.error))
    return Object.assign(new Error(state.error.message), { code: state.error.code });
  return undefined;
}

export function retainOpenedChildren<T extends { path: string; children?: T[] }>(
  previous: T[],
  incoming: T[],
): T[] {
  return incoming.map((entry) => {
    const old = previous.find((row) => row.path === entry.path);
    return !entry.children && old?.children ? { ...entry, children: old.children } : entry;
  });
}
