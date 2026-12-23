import type {
  NativeWorkerControlTarget,
  NativeWorkspaceChangesResult,
  NativeWorkspaceDiffResult,
  NativeWorkspaceDiffScope,
  NativeWorkspaceListResult,
  NativeWorkspaceReadResult,
} from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol';

import { panelStateScope } from '../../../utils/panel-state-scope.js';
import { noteRecentFile } from '../../../utils/recent-files-storage.js';
import type { FileEntry } from '../../workspace/file-tree.js';
import { isSilentWorkspaceError, type WorkspaceReads } from '../../workspace/workspace-reads.js';

import {
  diffEntryCacheKey,
  diffScopeCacheKey,
  isCacheEntryFresh,
  type NativeWorkspaceCache,
} from './workspace-cache.js';
import type { WorkspaceTab } from './workspace-effects.js';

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
  tab: WorkspaceTab;
  directory: string;
  listing?: NativeWorkspaceListResult;
  treeEntries: FileEntry[];
  changes?: NativeWorkspaceChangesResult;
  diffScope?: NativeWorkspaceDiffScope;
  baseRef?: string;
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
  onFileOpened?: (path: string, display: 'source' | 'diff', external?: boolean) => void;
}

/** A workspace file is shown: a tab for it, and a place in the session's recent files. */
export function fileOpened(ctx: WorkspaceIoContext, path: string, display: 'source' | 'diff') {
  ctx.onFileOpened?.(path, display, false);
  const { sessionId, executionNodeId } = ctx.target;
  noteRecentFile({ kind: 'native', sessionId, executionNodeId }, path, panelStateScope());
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

export function scopeRpcExtra(
  scope?: NativeWorkspaceDiffScope,
  baseRef?: string,
): Record<string, unknown> {
  if (scope !== 'branch') return {};
  return baseRef ? { scope: 'branch', baseRef } : { scope: 'branch' };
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
  diffScope?: NativeWorkspaceDiffScope;
  baseRef?: string;
}): Promise<void> {
  const { reads, cache, target, path, display, scopeKey, currentScope, diffScope, baseRef } =
    params;
  const diffKey = diffEntryCacheKey(path, diffScope, baseRef);
  const existing = display === 'source' ? cache.reads.peek(path) : cache.diffs.peek(diffKey);
  if (isCacheEntryFresh(existing)) return;
  const flightKey = `${scopeKey}\u001f${display}:${display === 'diff' ? diffKey : path}`;
  if (!cache.beginInFlight(flightKey)) return;
  const method =
    display === 'source'
      ? Methods.NATIVE_SESSION_WORKSPACE_READ
      : Methods.NATIVE_SESSION_WORKSPACE_DIFF;
  const reqParams = workspaceParams(
    target,
    display === 'diff' ? { path, ...scopeRpcExtra(diffScope, baseRef) } : { path },
  );
  try {
    if (display === 'source') {
      const result = await reads.read<NativeWorkspaceReadResult>(method, reqParams, () => {});
      if (currentScope() === scopeKey) cache.reads.set(path, result);
    } else {
      const result = await reads.read<NativeWorkspaceDiffResult>(method, reqParams, () => {});
      if (currentScope() === scopeKey) cache.diffs.set(diffKey, result);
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

export async function prefetchWorkspaceChanges(ctx: WorkspaceIoContext): Promise<void> {
  const reads = ctx.prefetchReads;
  if (!reads) return;
  const diffScope = ctx.host.diffScope ?? 'working-tree';
  const baseRef = diffScope === 'branch' ? ctx.host.baseRef || undefined : undefined;
  const existing = ctx.cache.peekChanges(diffScope, baseRef);
  if (isCacheEntryFresh(existing)) {
    if (existing) ctx.host.changes = existing.value;
    return;
  }
  const scopeKey = ctx.scopeKey;
  const activeDiffScopeKey = diffScopeCacheKey(diffScope, baseRef);
  const flightKey = `${scopeKey}\u001fchanges:${activeDiffScopeKey}`;
  if (!ctx.cache.beginInFlight(flightKey)) return;
  const reqParams = workspaceParams(ctx.target, scopeRpcExtra(diffScope, baseRef));
  try {
    const result = await reads.read<NativeWorkspaceChangesResult>(
      Methods.NATIVE_SESSION_WORKSPACE_CHANGES,
      reqParams,
      () => {},
    );
    if (ctx.currentScope() === scopeKey) {
      ctx.cache.setChanges(result, Date.now(), diffScope, baseRef);
      const currentDiffScopeKey = diffScopeCacheKey(
        ctx.host.diffScope,
        ctx.host.diffScope === 'branch' ? ctx.host.baseRef || undefined : undefined,
      );
      if (currentDiffScopeKey === activeDiffScopeKey) {
        ctx.host.changes = result;
      }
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
