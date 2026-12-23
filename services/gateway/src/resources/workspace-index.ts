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
/** How long a list nobody shows stays watched, so opening it again is instant. */
const IDLE_MS = 10 * 60_000;

export type IndexRequest = Omit<NodeFsIndexParams, 'root' | 'taskDir'>;

interface Source {
  id: string;
  target: ResolvedWorkspace;
  watch?: WorkspaceWatch;
  arming?: Promise<void>;
  /** The revision readers were last given; `null` after a list that failed. */
  revision?: string | null;
  /** Something changed since the list began. */
  dirty: boolean;
  dirtySince: number;
  lastEventAt: number;
  listedAt: number;
  /** Counts what `settled` recorded, so work that began before can tell it is out of date. */
  settlements: number;
  listing?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  timerAt: number;
}

interface Reader {
  /** Again on every list: the slot's run, and with it the task directory, moves on. */
  resolve(): Promise<ResolvedWorkspace>;
  queryId: string;
  keys: readonly ResourceKey[];
  readAt: number;
  source: Source;
}

export interface WorkspaceIndexDeps {
  list(target: ResolvedWorkspace, request: IndexRequest): Promise<WorkspaceIndexResult>;
  /** The readers, by `indexReaderId`, whose connected clients keep the list open. */
  observed(): ReadonlySet<string>;
  publish(key: ResourceKey): void;
  watch: WorkspaceObservations['watch'];
}

/** One person's view of one list: two who read the same session have keys of their own. */
export function indexReaderId(queryId: string, keys: readonly ResourceKey[]): string {
  return JSON.stringify([queryId, ...keys.map(resourceKeyId)]);
}

function sourceIdOf(target: ResolvedWorkspace): string {
  return JSON.stringify([target.binding.sourceId, target.taskDir ?? '']);
}

export class WorkspaceIndexes {
  private readonly sources = new Map<string, Source>();
  /** By `indexReaderId`. */
  private readonly readers = new Map<string, Reader>();
  private sweeping?: ReturnType<typeof setTimeout>;

  constructor(private readonly deps: WorkspaceIndexDeps) {}

  /** Brings the held list up to date, before the caller samples the keys' revisions. */
  async refresh(
    queryId: string,
    keys: readonly ResourceKey[],
    resolve: Reader['resolve'],
  ): Promise<ResolvedWorkspace> {
    // A caller that may not read this workspace fails here, and leaves no trace.
    const target = await resolve();
    const source = this.sourceOf(target);
    const id = indexReaderId(queryId, keys);
    const previous = this.readers.get(id)?.source;
    this.readers.delete(id);
    this.readers.set(id, { resolve, queryId, keys, readAt: Date.now(), source });
    if (previous && previous !== source) this.dropUnread(previous);
    this.sweeping ??= this.sweepLater();
    await this.settle(source);
    return target;
  }

  holds(queryId: string): boolean {
    return Boolean(this.sourceRead(queryId)?.revision);
  }

  /** What the last reader of this query was given. */
  private sourceRead(queryId: string): Source | undefined {
    return [...this.readers.values()].filter((reader) => reader.queryId === queryId).pop()?.source;
  }

  /** The held list, or what changed since `since`. Lists nothing after a `refresh`. */
  async answer(queryId: string, since: string | undefined): Promise<WorkspaceIndexResult> {
    const source = this.sourceRead(queryId);
    const accept = source?.revision;
    if (!source || !accept) throw new Error('The workspace index was dropped during the read');
    const { settlements } = source;
    const result = await this.deps.list(source.target, { accept, since });
    // Its machine restarted and listed again. A list that finished meanwhile is newer than this.
    if (source.settlements === settlements && this.isHeld(source))
      this.settled(source, result.revision);
    return result;
  }

  dispose(): void {
    clearTimeout(this.sweeping);
    this.sweeping = undefined;
    for (const source of this.sources.values()) this.drop(source);
    this.readers.clear();
  }

  private async settle(source: Source): Promise<void> {
    await this.arm(source);
    if (source.watch && source.revision) {
      if (!source.dirty) return;
      if (Date.now() < source.listedAt + RELIST_INTERVAL_MS) return this.schedule(source);
    }
    await this.list(source);
  }

  private sourceOf(target: ResolvedWorkspace): Source {
    const id = sourceIdOf(target);
    let source = this.sources.get(id);
    if (!source) {
      source = {
        id,
        target,
        dirty: true,
        dirtySince: 0,
        lastEventAt: 0,
        listedAt: 0,
        settlements: 0,
        timerAt: 0,
      };
      if (this.sources.size >= MAX_SOURCES) this.evict(this.sources.values().next().value!);
    }
    // The latest binding carries the connection that is current now.
    source.target = target;
    this.sources.delete(id);
    this.sources.set(id, source);
    return source;
  }

  private isHeld(source: Source): boolean {
    return this.sources.get(source.id) === source;
  }

  private readersOf(source: Source): Array<[string, Reader]> {
    return [...this.readers].filter(([, reader]) => reader.source === source);
  }

  /** Whether no later read took this reader's place. */
  private reads([id, reader]: [string, Reader]): boolean {
    return this.readers.get(id) === reader;
  }

  private drop(source: Source): void {
    this.sources.delete(source.id);
    clearTimeout(source.timer);
    source.watch?.close();
    source.watch = undefined;
  }

  private dropUnread(source: Source): void {
    if (!this.readersOf(source).length) this.drop(source);
  }

  /** Clients that still show this list read again, which starts a new source. */
  private evict(source: Source): void {
    this.drop(source);
    for (const entry of this.readersOf(source)) this.forget(entry);
  }

  /** Its clients, if any are left, read again and are given the answer that holds now. */
  private forget([id, reader]: [string, Reader]): void {
    this.readers.delete(id);
    for (const key of reader.keys) this.deps.publish(key);
  }

  private sweepLater(): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      this.sweeping = undefined;
      const observed = this.deps.observed();
      const now = Date.now();
      for (const [id, reader] of this.readers) {
        if (observed.has(id)) reader.readAt = now;
        else if (now >= reader.readAt + IDLE_MS) {
          this.readers.delete(id);
          this.dropUnread(reader.source);
        }
      }
      if (this.readers.size) this.sweeping = this.sweepLater();
    }, IDLE_MS).unref();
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
          if (!this.isHeld(source)) return watch.close();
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
    if (!this.isHeld(source)) return;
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
    // An event must not wait for a retry that was planned before it.
    if (source.timer && source.timerAt <= at) return;
    clearTimeout(source.timer);
    source.timerAt = at;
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
    if (!source.dirty || !this.isHeld(source)) return;
    if (Date.now() < this.dueAt(source)) return this.schedule(source);
    const observed = this.deps.observed();
    const looking = this.readersOf(source)
      .filter(([id, reader]) => observed.has(id) || Date.now() < reader.readAt + ADMISSION_MS)
      .sort(([left], [right]) => Number(observed.has(right)) - Number(observed.has(left)));
    // Nobody looks: the next read lists.
    if (!looking.length) {
      source.dirtySince = 0;
      return;
    }
    const { settlements } = source;
    const { target, by, lost } = await this.resolveAny(looking);
    // A read that came meanwhile resolved the workspace itself, and knows better.
    const outdated =
      !this.isHeld(source) ||
      source.settlements !== settlements ||
      !(by ? this.reads(by) : lost.some((entry) => this.reads(entry)));
    if (outdated) {
      if (source.dirty && this.isHeld(source)) this.schedule(source);
      return;
    }
    if (!target) {
      // The readers are given the error itself when they read again.
      this.settled(source, null);
      source.listedAt = Date.now();
      this.schedule(source, source.listedAt + RETRY_MS);
      return;
    }
    // Several sessions can share a directory; one that ended must not stop the others.
    for (const entry of lost) if (this.reads(entry)) this.forget(entry);
    if (sourceIdOf(target) !== source.id) {
      // A new run brought a new task directory, so a new source. Its readers hold the old list,
      // and find the new one when they read.
      for (const [, reader] of looking) for (const key of reader.keys) this.deps.publish(key);
      return;
    }
    source.target = target;
    // After a failure `list` told the readers, who get the error itself when they read, and
    // planned the next one.
    await Promise.allSettled([this.settle(source)]);
  }

  /** The workspace as the first reader that may still read it resolves it; the others are `lost`. */
  private async resolveAny(looking: ReadonlyArray<[string, Reader]>): Promise<{
    target?: ResolvedWorkspace;
    by?: [string, Reader];
    lost: Array<[string, Reader]>;
  }> {
    const lost: Array<[string, Reader]> = [];
    for (const by of looking) {
      try {
        return { target: await by[1].resolve(), by, lost };
      } catch {
        // `relist` tells these readers, and they are given the error when they read again.
        lost.push(by);
      }
    }
    return { lost };
  }

  private list(source: Source): Promise<void> {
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
        // Something changed after this list began, and its own timer may have found it running.
        if (source.dirty) this.schedule(source);
      } catch (error) {
        source.dirty = true;
        this.settled(source, null);
        this.schedule(source, Date.now() + RETRY_MS);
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
    source.settlements++;
    if (previous === undefined || previous === revision) return;
    const keys = this.readersOf(source).flatMap(([, reader]) => reader.keys);
    for (const key of new Map(keys.map((key) => [resourceKeyId(key), key])).values())
      this.deps.publish(key);
  }
}
