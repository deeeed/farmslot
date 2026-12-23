// When to list a workspace's files again, and whom to tell. The indexer on the machine that
// holds the files lists them and keeps the lists; the gateway keeps the last revision.
import type { NodeFsIndexParams, WorkspaceIndexResult } from '@farmslot/protocol';
import { type ResourceKey, resourceKeyId } from '@farmslot/protocol/client-cache';

import type { WorkspaceObservations, WorkspaceWatch } from './workspace-observations.js';
import type { ResolvedWorkspace } from './workspace-read.js';

/** After the last event of a burst. */
const SETTLE_MS = 300;
/** Between two lists, and the longest a burst can hold one back. */
const RELIST_INTERVAL_MS = 2_000;
/** A failed list has no event that would announce its recovery. */
const RETRY_MS = 10_000;
/** A first read arrives before its client is registered as an observer. */
const ADMISSION_MS = 5_000;
const MAX_SOURCES = 64;

export type IndexRequest = Omit<NodeFsIndexParams, 'root' | 'taskDir'>;

interface Source {
  id: string;
  target: ResolvedWorkspace;
  keys: Map<string, ResourceKey>;
  watch?: WorkspaceWatch;
  arming?: Promise<void>;
  /** The revision readers were last given; `null` after a list that failed. */
  revision?: string | null;
  /** Something changed since the list began. */
  dirty: boolean;
  dirtySince: number;
  lastEventAt: number;
  listedAt: number;
  listing?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
}

interface Reader {
  /** Again on every list: the slot's run, and with it the task directory, moves on. */
  resolve(): Promise<ResolvedWorkspace>;
  keys: readonly ResourceKey[];
  readAt: number;
  source?: Source;
}

export interface WorkspaceIndexDeps {
  list(target: ResolvedWorkspace, request: IndexRequest): Promise<WorkspaceIndexResult>;
  /** The queries that connected clients keep open. */
  observed(): ReadonlySet<string>;
  publish(key: ResourceKey): void;
  watch: WorkspaceObservations['watch'];
}

export class WorkspaceIndexes {
  private readonly sources = new Map<string, Source>();
  private readonly readers = new Map<string, Reader>();

  constructor(private readonly deps: WorkspaceIndexDeps) {}

  /** Brings the held list up to date, before the caller samples the keys' revisions. */
  async refresh(
    queryId: string,
    keys: readonly ResourceKey[],
    resolve: Reader['resolve'],
  ): Promise<ResolvedWorkspace> {
    const readAt = Date.now();
    // Kept, not replaced: a read under way sets its source.
    const reader = this.readers.get(queryId) ?? { resolve, keys, readAt };
    Object.assign(reader, { resolve, keys, readAt });
    this.readers.set(queryId, reader);
    const source = await this.settle(reader);
    return source.target;
  }

  /** The held list, or what changed since `since`. Lists nothing after a `refresh`. */
  async answer(queryId: string, since: string | undefined): Promise<WorkspaceIndexResult> {
    const source = this.readers.get(queryId)?.source;
    if (!source?.revision) throw new Error('The workspace index was dropped during the read');
    const result = await this.deps.list(source.target, { accept: source.revision, since });
    // The machine restarted and listed again.
    this.settled(source, result.revision);
    return result;
  }

  dispose(): void {
    for (const source of this.sources.values()) this.drop(source);
    this.readers.clear();
  }

  private async settle(reader: Reader): Promise<Source> {
    const source = this.sourceOf(reader, await reader.resolve());
    await this.arm(source);
    if (source.watch && source.revision) {
      if (!source.dirty) return source;
      if (Date.now() < source.listedAt + RELIST_INTERVAL_MS) {
        this.schedule(source);
        return source;
      }
    }
    await this.list(source);
    return source;
  }

  private sourceOf(reader: Reader, target: ResolvedWorkspace): Source {
    const id = JSON.stringify([target.binding.sourceId, target.taskDir ?? '']);
    let source = this.sources.get(id);
    if (!source) {
      source = {
        id,
        target,
        keys: new Map(),
        dirty: true,
        dirtySince: 0,
        lastEventAt: 0,
        listedAt: 0,
      };
      if (this.sources.size >= MAX_SOURCES) this.evict(this.sources.values().next().value!);
    }
    // The latest binding carries the connection that is current now.
    source.target = target;
    this.sources.delete(id);
    this.sources.set(id, source);
    for (const key of reader.keys) source.keys.set(resourceKeyId(key), key);
    const previous = reader.source;
    reader.source = source;
    if (previous && previous !== source && !this.readersOf(previous).length) this.drop(previous);
    return source;
  }

  private readersOf(source: Source): Array<[string, Reader]> {
    return [...this.readers].filter(([, reader]) => reader.source === source);
  }

  private drop(source: Source): void {
    this.sources.delete(source.id);
    clearTimeout(source.timer);
    source.watch?.close();
    source.watch = undefined;
  }

  /** Clients that still show this list read again, which starts a new source. */
  private evict(source: Source): void {
    this.drop(source);
    for (const [queryId] of this.readersOf(source)) this.readers.delete(queryId);
    for (const key of source.keys.values()) this.deps.publish(key);
  }

  private arm(source: Source): Promise<void> | undefined {
    if (source.watch) return undefined;
    source.arming ??= this.deps
      .watch(source.target.binding, {
        changed: () => this.changed(source),
        lost: () => {
          source.watch = undefined;
          this.changed(source);
        },
      })
      .then(
        (watch) => {
          if (this.sources.get(source.id) !== source) return watch.close();
          source.watch = watch;
          // Whatever happened while nothing watched went unseen.
          source.dirty = true;
        },
        // This machine cannot watch, or not now. The list is then checked on every read, and a
        // workspace that is really gone fails there with its own error.
        () => undefined,
      )
      .finally(() => {
        source.arming = undefined;
      });
    return source.arming;
  }

  private changed(source: Source): void {
    if (this.sources.get(source.id) !== source) return;
    source.lastEventAt = Date.now();
    if (!source.dirty || !source.dirtySince) source.dirtySince = source.lastEventAt;
    source.dirty = true;
    this.schedule(source);
  }

  private dueAt(source: Source): number {
    return Math.max(
      source.listedAt + RELIST_INTERVAL_MS,
      Math.min(source.lastEventAt + SETTLE_MS, source.dirtySince + RELIST_INTERVAL_MS),
    );
  }

  private schedule(source: Source, at = this.dueAt(source)): void {
    if (source.timer) return;
    source.timer = setTimeout(
      () => {
        source.timer = undefined;
        void this.relist(source);
      },
      Math.max(0, at - Date.now()),
    );
    source.timer.unref();
  }

  private async relist(source: Source): Promise<void> {
    if (!source.dirty || this.sources.get(source.id) !== source) return;
    if (Date.now() < this.dueAt(source)) return this.schedule(source);
    const observed = this.deps.observed();
    const reader = this.readersOf(source).find(
      ([queryId, held]) => observed.has(queryId) || Date.now() < held.readAt + ADMISSION_MS,
    )?.[1];
    // Nobody looks: the next read lists.
    if (!reader) {
      source.dirtySince = 0;
      return;
    }
    try {
      const current = await this.settle(reader);
      // A new run brought a new task directory, so a new source: its readers hold the old list.
      if (current !== source) for (const key of reader.keys) this.deps.publish(key);
    } catch {
      // `settle` failed for the readers too: they read again and are given the error itself.
      this.settled(source, null);
      source.dirty = true;
      this.schedule(source, Date.now() + RETRY_MS);
    }
  }

  private list(source: Source): Promise<void> {
    // A change after this list began leaves the source dirty, and its timer lists again.
    source.listing ??= (async () => {
      const watched = source.watch !== undefined;
      source.dirty = false;
      source.dirtySince = 0;
      source.listedAt = Date.now();
      try {
        const { revision } = await this.deps.list(source.target, {
          summary: true,
          ...(watched ? {} : { unwatched: true }),
        });
        this.settled(source, revision);
      } catch (error) {
        source.dirty = true;
        this.settled(source, null);
        throw error;
      } finally {
        source.listing = undefined;
      }
    })();
    return source.listing;
  }

  private settled(source: Source, revision: string | null): void {
    const previous = source.revision;
    source.revision = revision;
    if (previous === undefined || previous === revision) return;
    for (const key of source.keys.values()) this.deps.publish(key);
  }
}
