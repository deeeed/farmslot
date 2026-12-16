import {
  Methods,
  type NativeWorkerControlTarget,
  type NativeWorkspaceChangesResult,
  type NativeWorkspaceDiffResult,
  type NativeWorkspaceListResult,
  type NativeWorkspaceReadResult,
} from '@farmslot/protocol';

import type { FileEntry } from '../../workspace/file-tree.js';
import {
  isSilentWorkspaceError,
  WorkspaceReadCancelledError,
  type WorkspaceReads,
  WorkspaceReadUnavailableError,
} from '../../workspace/workspace-reads.js';

import { isCacheEntryFresh, type NativeWorkspaceCache } from './workspace-cache.js';
import { workspaceOpenError } from './workspace-open-error.js';
import { mergeTreeChildren, toFileEntries } from './workspace-tree.js';

/** Commands a native view sends. Its reads come from the shared resource cache. */
export type NativeSessionCommand =
  | typeof Methods.NATIVE_SESSION_CREATE
  | typeof Methods.NATIVE_SESSION_SET_APPROVAL_MODE
  | typeof Methods.NATIVE_SESSION_RENAME
  | typeof Methods.NATIVE_SESSION_ATTACHMENT_UPLOAD
  | typeof Methods.NATIVE_SESSION_SEND
  | typeof Methods.NATIVE_SESSION_RESPOND
  | typeof Methods.NATIVE_SESSION_INTERRUPT
  | typeof Methods.NATIVE_SESSION_CANCEL
  | typeof Methods.NATIVE_SESSION_EDIT_QUEUED
  | typeof Methods.NATIVE_SESSION_STEER_ALL_QUEUED
  | typeof Methods.NATIVE_SESSION_TURN_DIFF
  | typeof Methods.NATIVE_SESSION_SUBAGENT_READ
  | typeof Methods.NATIVE_SESSION_WORKSPACE_RESOLVE
  | typeof Methods.NATIVE_SESSION_CLOSE
  | typeof Methods.NATIVE_PROFILE_ADD
  | typeof Methods.NATIVE_PROFILE_REMOVE
  | typeof Methods.SLOT_RELEASE_MANUAL;

export interface NativeSessionApi {
  request<T = unknown>(method: NativeSessionCommand, params?: unknown): Promise<T>;
}

export interface WorkspaceReadHandle {
  clear(): void;
  releaseMethods(methods: string[]): void;
  drop?(method: string, params: Record<string, unknown>): void;
  status: string;
  error: string;
  retry(): Promise<unknown>;
  read: WorkspaceReads['read'];
}

export interface WorkspaceTarget {
  sessionId: string;
  executionNodeId: string;
  worker?: NativeWorkerControlTarget;
}

export interface WorkspaceHostState {
  tab: 'files' | 'changes';
  directory: string;
  listing?: NativeWorkspaceListResult;
  treeEntries: FileEntry[];
  changes?: NativeWorkspaceChangesResult;
  selected: string;
  externalPath?: string;
  source?: NativeWorkspaceReadResult;
  diff?: NativeWorkspaceDiffResult;
  display: 'source' | 'diff';
  line: number;
  error: string;
  loading: boolean;
}

export interface WorkspaceIoContext {
  host: WorkspaceHostState;
  reads: WorkspaceReadHandle;
  prefetchReads?: WorkspaceReadHandle;
  cache: NativeWorkspaceCache;
  target: WorkspaceTarget;
  scopeKey: string;
  nextRevision(): number;
  isCurrentRevision(revision: number): boolean;
  currentScope(): string;
}

export function workspaceParams(
  target: WorkspaceTarget,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    sessionId: target.sessionId,
    executionNodeId: target.executionNodeId,
    ...(target.worker ? { worker: target.worker } : {}),
    ...extra,
  };
}

/**
 * Opens `path` in the Files tab at `line`. The file is read first; the tree moves to its directory
 * only once the read succeeds; a failed read, even over stale cached bytes, leaves the tree.
 */
export async function openWorkspacePath(
  ctx: WorkspaceIoContext,
  path: string,
  line = 0,
): Promise<void> {
  const read = { path, display: 'source' as const, target: ctx.target, line, current: true };
  if (!(await loadWorkspaceFile(ctx, read))) return;
  const directory = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.';
  if (ctx.host.tab === 'files' && ctx.host.directory === directory) return;
  ctx.host.tab = 'files';
  ctx.host.directory = directory;
  ctx.host.treeEntries = [];
  await refreshWorkspaceTab(ctx);
}

export async function openExternalWorkspacePath(
  ctx: WorkspaceIoContext,
  path: string,
  line = 0,
): Promise<void> {
  const revision = ctx.nextRevision();
  ctx.host.externalPath = path;
  ctx.host.selected = '';
  ctx.host.display = 'source';
  ctx.host.line = line;
  ctx.host.source = undefined;
  ctx.host.diff = undefined;
  ctx.host.error = '';
  ctx.host.loading = true;
  ctx.reads.releaseMethods([
    Methods.NATIVE_SESSION_WORKSPACE_READ,
    Methods.NATIVE_SESSION_WORKSPACE_DIFF,
  ]);
  try {
    const apply = (incoming: NativeWorkspaceReadResult) => {
      if (!ctx.isCurrentRevision(revision)) return;
      ctx.host.source = incoming;
      ctx.host.externalPath = incoming.externalSource ? incoming.path || path : path;
      ctx.host.diff = undefined;
      ctx.host.error = '';
    };
    const result = await ctx.reads.read<NativeWorkspaceReadResult>(
      Methods.NATIVE_SESSION_WORKSPACE_READ,
      workspaceParams(ctx.target, { path, allowExternal: true }),
      apply,
      { current: true },
    );
    apply(result);
  } catch (error) {
    if (ctx.isCurrentRevision(revision) && !isSilentWorkspaceError(error)) {
      ctx.host.error = workspaceOpenError(path, error);
    }
  } finally {
    if (ctx.isCurrentRevision(revision)) ctx.host.loading = false;
  }
}

export async function expandWorkspaceDirectory(
  ctx: WorkspaceIoContext,
  dirPath: string,
): Promise<void> {
  const isRoot = dirPath === ctx.host.directory;
  const hit = ctx.cache.lists.get(dirPath);
  if (hit) {
    ctx.host.treeEntries = mergeTreeChildren(
      ctx.host.treeEntries ?? [],
      dirPath,
      toFileEntries(hit.value.entries),
      isRoot,
    );
    if (isCacheEntryFresh(hit)) return;
  }
  try {
    await fetchWorkspaceDirectory(ctx, dirPath);
  } catch (error) {
    if (!isSilentWorkspaceError(error)) ctx.host.error = (error as Error).message;
  }
}

export function resetWorkspaceHostData(host: WorkspaceHostState, cache?: NativeWorkspaceCache) {
  host.listing = undefined;
  host.treeEntries = [];
  host.changes = undefined;
  host.externalPath = '';
  host.source = undefined;
  host.diff = undefined;
  cache?.clear();
}

export async function fetchWorkspaceDirectory(
  ctx: WorkspaceIoContext,
  dirPath: string,
  revision?: number,
  current = false,
): Promise<void> {
  const isActive = () =>
    revision === undefined
      ? ctx.currentScope() === ctx.scopeKey
      : ctx.isCurrentRevision(revision) && ctx.currentScope() === ctx.scopeKey;
  const apply = (incoming: NativeWorkspaceListResult) => {
    if (ctx.currentScope() !== ctx.scopeKey) return;
    ctx.cache.lists.set(dirPath, incoming);
    if (!isActive()) return;
    const isRoot = dirPath === ctx.host.directory;
    if (isRoot) ctx.host.listing = incoming;
    ctx.host.treeEntries = mergeTreeChildren(
      ctx.host.treeEntries ?? [],
      dirPath,
      toFileEntries(incoming.entries),
      isRoot,
    );
    ctx.host.error = '';
  };
  const result = await ctx.reads.read<NativeWorkspaceListResult>(
    Methods.NATIVE_SESSION_WORKSPACE_LIST,
    workspaceParams(ctx.target, { path: dirPath }),
    apply,
    { current },
  );
  apply(result);
}

export async function loadWorkspaceFile(
  ctx: WorkspaceIoContext,
  params: {
    path: string;
    display: 'source' | 'diff';
    target: WorkspaceTarget;
    line: number;
    background?: boolean;
    /** Settle on the current read outcome, not on cached or retained bytes of an earlier read. */
    current?: boolean;
  },
): Promise<boolean> {
  const { path, display, target, line, background = false, current = false } = params;
  const revision = ctx.nextRevision();
  ctx.host.externalPath = '';
  ctx.host.line = line;
  ctx.host.selected = path;
  ctx.host.display = display;
  ctx.host.error = '';
  ctx.reads.releaseMethods([
    Methods.NATIVE_SESSION_WORKSPACE_READ,
    Methods.NATIVE_SESSION_WORKSPACE_DIFF,
  ]);
  const hit = display === 'source' ? ctx.cache.reads.get(path) : ctx.cache.diffs.get(path);
  if (hit) {
    if (display === 'source') {
      ctx.host.source = hit.value as NativeWorkspaceReadResult;
      ctx.host.diff = undefined;
    } else {
      ctx.host.diff = hit.value as NativeWorkspaceDiffResult;
      ctx.host.source = undefined;
    }
    ctx.host.loading = false;
    if (isCacheEntryFresh(hit) && !background && !current) return true;
  } else if (!background) {
    ctx.host.source = undefined;
    ctx.host.diff = undefined;
    ctx.host.loading = true;
  }
  try {
    if (display === 'source') {
      const apply = (incoming: NativeWorkspaceReadResult) => {
        ctx.cache.reads.set(path, incoming);
        if (ctx.isCurrentRevision(revision)) {
          ctx.host.source = incoming;
          ctx.host.diff = undefined;
          ctx.host.error = '';
        }
      };
      const result = await ctx.reads.read<NativeWorkspaceReadResult>(
        Methods.NATIVE_SESSION_WORKSPACE_READ,
        workspaceParams(target, { path }),
        apply,
        { current },
      );
      apply(result);
    } else {
      const apply = (incoming: NativeWorkspaceDiffResult) => {
        ctx.cache.diffs.set(path, incoming);
        if (ctx.isCurrentRevision(revision)) {
          ctx.host.diff = incoming;
          ctx.host.source = undefined;
          ctx.host.error = '';
        }
      };
      const result = await ctx.reads.read<NativeWorkspaceDiffResult>(
        Methods.NATIVE_SESSION_WORKSPACE_DIFF,
        workspaceParams(target, { path }),
        apply,
      );
      apply(result);
    }
    return ctx.isCurrentRevision(revision);
  } catch (error) {
    if (ctx.isCurrentRevision(revision) && !isSilentWorkspaceError(error)) {
      ctx.host.error = workspaceOpenError(path, error);
    }
    return false;
  } finally {
    if (ctx.isCurrentRevision(revision)) ctx.host.loading = false;
  }
}

async function refreshFilesTab(
  ctx: WorkspaceIoContext,
  revision: number | undefined,
  options: { background: boolean; force: boolean; expandedDirs: readonly string[] },
): Promise<void> {
  await fetchWorkspaceDirectory(ctx, ctx.host.directory, revision, options.force);
  if (
    ctx.host.directory === '.' &&
    ctx.prefetchReads &&
    (!ctx.host.changes || options.background || options.force)
  ) {
    void prefetchWorkspaceChanges(ctx);
  }
  if (!options.background && !options.force) return;
  for (const dir of options.expandedDirs.slice(0, 10)) {
    if (dir !== ctx.host.directory) void expandWorkspaceDirectory(ctx, dir);
  }
}

async function refreshChangesTab(
  ctx: WorkspaceIoContext,
  revision: number | undefined,
  current: boolean,
): Promise<void> {
  const isActive = () =>
    revision === undefined
      ? ctx.currentScope() === ctx.scopeKey
      : ctx.isCurrentRevision(revision) && ctx.currentScope() === ctx.scopeKey;
  const apply = (incoming: NativeWorkspaceChangesResult) => {
    if (ctx.currentScope() !== ctx.scopeKey) return;
    ctx.cache.setChanges(incoming);
    if (!isActive()) return;
    ctx.host.changes = incoming;
    ctx.host.error = '';
  };
  const result = await ctx.reads.read<NativeWorkspaceChangesResult>(
    Methods.NATIVE_SESSION_WORKSPACE_CHANGES,
    workspaceParams(ctx.target),
    apply,
    { current },
  );
  apply(result);
}

export async function refreshWorkspaceTab(
  ctx: WorkspaceIoContext,
  options: { background?: boolean; force?: boolean; expandedDirs?: readonly string[] } = {},
): Promise<void> {
  const { background = false, force = false, expandedDirs = [] } = options;
  if (force) ctx.cache.invalidateForLiveEdit();
  if (!background) ctx.reads.clear();
  const selectedBefore = ctx.host.selected;
  // Background live refreshes never bump revision so an in-flight user file load is not dropped.
  const revision = background ? undefined : ctx.nextRevision();
  const isActive = () =>
    revision === undefined
      ? ctx.currentScope() === ctx.scopeKey
      : ctx.isCurrentRevision(revision) && ctx.currentScope() === ctx.scopeKey;
  const cachedHit = applyCachedTabSnapshot(ctx);
  if (!background && !force && cachedHit === 'fresh') {
    ctx.host.loading = false;
    ctx.host.error = '';
    if (ctx.host.selected) {
      await loadWorkspaceFile(ctx, {
        path: ctx.host.selected,
        display: ctx.host.display,
        target: ctx.target,
        line: ctx.host.line,
      });
    }
    return;
  }
  if (!background && cachedHit === 'miss') ctx.host.loading = true;
  ctx.host.error = '';
  let restoreSelected = false;
  try {
    if (ctx.host.tab === 'files') {
      await refreshFilesTab(ctx, revision, { background, force, expandedDirs });
    } else {
      await refreshChangesTab(ctx, revision, force);
    }
    restoreSelected = true;
  } catch (error) {
    if (error instanceof WorkspaceReadUnavailableError) restoreSelected = true;
    else if (isActive() && !(error instanceof WorkspaceReadCancelledError))
      ctx.host.error = (error as Error).message;
  } finally {
    if (!background && isActive()) ctx.host.loading = false;
  }
  const canRestoreFile =
    restoreSelected &&
    isActive() &&
    Boolean(ctx.host.selected) &&
    (!background || (!ctx.host.loading && ctx.host.selected === selectedBefore));
  if (canRestoreFile) {
    await loadWorkspaceFile(ctx, {
      path: ctx.host.selected,
      display: ctx.host.display,
      target: ctx.target,
      line: ctx.host.line,
      background,
    });
  }
}

function applyCachedTabSnapshot(ctx: WorkspaceIoContext): 'fresh' | 'stale' | 'miss' {
  if (ctx.host.tab === 'files') {
    const hit = ctx.cache.lists.get(ctx.host.directory);
    if (!hit) return 'miss';
    ctx.host.listing = hit.value;
    ctx.host.treeEntries = mergeTreeChildren(
      ctx.host.treeEntries ?? [],
      ctx.host.directory,
      toFileEntries(hit.value.entries),
      true,
    );
    return isCacheEntryFresh(hit) ? 'fresh' : 'stale';
  }
  if (!ctx.cache.changes) return 'miss';
  ctx.host.changes = ctx.cache.changes.value;
  return isCacheEntryFresh(ctx.cache.changes) ? 'fresh' : 'stale';
}

/** Prefetches a file source or diff quietly into `cache` without touching active view state. */
export async function prefetchWorkspaceEntry(params: {
  reads: WorkspaceReadHandle;
  cache: NativeWorkspaceCache;
  target: WorkspaceTarget;
  path: string;
  display: 'source' | 'diff';
  scopeKey: string;
  currentScope: () => string;
}): Promise<void> {
  const { reads, cache, target, path, display, scopeKey, currentScope } = params;
  const existing = display === 'source' ? cache.reads.peek(path) : cache.diffs.peek(path);
  if (isCacheEntryFresh(existing)) return;
  const flightKey = `${scopeKey}\u001f${display}:${path}`;
  if (!cache.beginInFlight(flightKey)) return;
  const method =
    display === 'source'
      ? Methods.NATIVE_SESSION_WORKSPACE_READ
      : Methods.NATIVE_SESSION_WORKSPACE_DIFF;
  const reqParams = workspaceParams(target, { path });
  try {
    if (display === 'source') {
      const result = await reads.read<NativeWorkspaceReadResult>(method, reqParams, () => {});
      if (currentScope() === scopeKey) cache.reads.set(path, result);
    } else {
      const result = await reads.read<NativeWorkspaceDiffResult>(method, reqParams, () => {});
      if (currentScope() === scopeKey) cache.diffs.set(path, result);
    }
  } catch (error) {
    if (!isSilentWorkspaceError(error)) {
      console.debug('[native-workspace] prefetch skipped:', (error as Error).message);
    }
  } finally {
    reads.drop?.(method, reqParams);
    if (currentScope() === scopeKey) cache.endInFlight(flightKey);
  }
}

async function prefetchWorkspaceChanges(ctx: WorkspaceIoContext): Promise<void> {
  const reads = ctx.prefetchReads;
  if (!reads) return;
  if (isCacheEntryFresh(ctx.cache.changes)) {
    if (ctx.cache.changes) ctx.host.changes = ctx.cache.changes.value;
    return;
  }
  const scopeKey = ctx.scopeKey;
  const flightKey = `${scopeKey}\u001fchanges`;
  if (!ctx.cache.beginInFlight(flightKey)) return;
  const reqParams = workspaceParams(ctx.target);
  try {
    const result = await reads.read<NativeWorkspaceChangesResult>(
      Methods.NATIVE_SESSION_WORKSPACE_CHANGES,
      reqParams,
      () => {},
    );
    if (ctx.currentScope() === scopeKey) {
      ctx.cache.setChanges(result);
      ctx.host.changes = result;
    }
  } catch (error) {
    if (!isSilentWorkspaceError(error)) {
      console.debug('[native-workspace] changes overlay skipped:', (error as Error).message);
    }
  } finally {
    reads.drop?.(Methods.NATIVE_SESSION_WORKSPACE_CHANGES, reqParams);
    if (ctx.currentScope() === scopeKey) ctx.cache.endInFlight(flightKey);
  }
}
