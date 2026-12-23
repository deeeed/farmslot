import type { WorkspaceIndexResult } from '@farmslot/protocol';
import type { GatewayResourceCache, ResourceQueryState } from '@farmslot/protocol/client-cache';
import { type FileSearchPaths, prepareFileSearch } from '@farmslot/protocol/workspace-files';

import {
  getResourceCache,
  getResourceWorkspaceKey,
  subscribeResourceCache,
} from '../../resource-cache.js';

import { type WorkspaceFilesTarget, workspaceIndexQuery } from './workspace-files-target.js';

const NO_PATHS: readonly string[] = [];

/**
 * One workspace's file list, read while something shows it. An observed list is listed again on
 * its machine after every change, so nothing observes it in the background.
 */
export class WorkspaceFileIndex {
  state: ResourceQueryState<WorkspaceIndexResult> = { status: 'loading' };
  private readonly listeners = new Set<() => void>();
  private bound?: { cache: GatewayResourceCache; key: string };
  private stopQuery?: () => void;
  private stopOwner?: () => void;
  private prepared?: { from: readonly string[]; files: FileSearchPaths };

  constructor(private readonly target: () => WorkspaceFilesTarget | undefined) {}

  get paths(): readonly string[] {
    return this.state.data?.full ?? NO_PATHS;
  }

  get complete(): boolean {
    return this.state.data?.truncated === false;
  }

  /** The list made ready to search, once for each list. */
  get files(): FileSearchPaths {
    const from = this.paths;
    if (this.prepared?.from !== from) this.prepared = { from, files: prepareFileSearch(from) };
    return this.prepared.files;
  }

  /** Shows the held list at once and asks for a newer one behind it. */
  observe(listener: () => void): () => void {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.stopOwner = subscribeResourceCache(() => this.bind());
    this.bind();
    // Nobody was told of changes while nothing observed the list.
    void this.refresh();
    return () => {
      if (this.listeners.delete(listener) && !this.listeners.size) this.release();
    };
  }

  /** Reads the list once, for a screen that will likely want it. */
  warm(): void {
    if (this.listeners.size) return;
    const stop = this.observe(() => {});
    void this.refresh().finally(stop);
  }

  async refresh(): Promise<void> {
    const query = this.query();
    const cache = getResourceCache();
    // A failed read is reported by the observed state.
    if (query && cache && this.listeners.size) await cache.retry(query);
  }

  /** The screen may have moved to another workspace. */
  sync(): void {
    if (this.listeners.size) this.bind();
    else if (this.bound && this.bound.key !== this.query()?.id) this.reset();
  }

  dispose(): void {
    this.listeners.clear();
    this.release();
  }

  private query() {
    const target = this.target();
    return target && workspaceIndexQuery(target);
  }

  private release(): void {
    this.stopOwner?.();
    this.stopOwner = undefined;
    this.stopQuery?.();
    this.stopQuery = undefined;
  }

  private reset(): void {
    this.stopQuery?.();
    this.stopQuery = undefined;
    this.bound = undefined;
    this.prepared = undefined;
    this.state = { status: 'loading' };
  }

  private bind(): void {
    const cache = getResourceCache();
    const query = this.query();
    const owner = getResourceWorkspaceKey();
    if (cache && query && this.stopQuery && this.bound?.cache === cache) {
      if (this.bound.key === query.id) return;
    }
    if (this.bound && (this.bound.cache !== cache || this.bound.key !== query?.id)) this.reset();
    this.stopQuery?.();
    this.stopQuery = undefined;
    if (!cache || !query) return this.notify();
    const bound = { cache, key: query.id };
    this.bound = bound;
    let active = true;
    const stop = cache.observe(query, (state) => {
      if (!active || this.bound !== bound || owner !== getResourceWorkspaceKey()) return;
      this.state = state;
      this.notify();
    });
    this.stopQuery = () => {
      active = false;
      stop();
    };
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
