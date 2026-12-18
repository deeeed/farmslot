import {
  Methods,
  type NativeWorkspaceChangesResult,
  type NativeWorkspaceDiffResult,
  type NativeWorkspaceListResult,
  type NativeWorkspaceReadResult,
} from '@farmslot/protocol';

import {
  isSilentWorkspaceError,
  WorkspaceReadCancelledError,
  WorkspaceReadUnavailableError,
} from '../../workspace/workspace-reads.js';

import { diffEntryCacheKey, isCacheEntryFresh } from './workspace-cache.js';
import { workspaceOpenError } from './workspace-open-error.js';
import {
  prefetchWorkspaceChanges,
  prefetchWorkspaceEntry,
  resetWorkspaceHostData,
  scopeRpcExtra,
  type WorkspaceHostState,
  type WorkspaceIoContext,
  workspaceParams,
  type WorkspaceReadHandle,
  type WorkspaceTarget,
} from './workspace-prefetch.js';
import { ancestorDirectories, mergeTreeChildren, toFileEntries } from './workspace-tree.js';

export type { NativeSessionApi, NativeSessionCommand } from './native-session-api.js';
export {
  prefetchWorkspaceEntry,
  resetWorkspaceHostData,
  type WorkspaceHostState,
  type WorkspaceIoContext,
  workspaceParams,
  type WorkspaceReadHandle,
  type WorkspaceTarget,
};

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
    if (ctx.isCurrentRevision(revision)) {
      ctx.onFileOpened?.(ctx.host.externalPath || path, 'source', true);
    }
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

export async function ensureWorkspaceAncestorsLoaded(
  ctx: WorkspaceIoContext,
  targetPath: string,
  expandedDirs?: Set<string>,
  includeTargetAsDir = false,
): Promise<void> {
  const dirs = ancestorDirectories(targetPath, ctx.host.directory);
  if (includeTargetAsDir && targetPath && targetPath !== '.' && !dirs.includes(targetPath)) {
    dirs.push(targetPath);
  }
  for (const dir of dirs) {
    expandedDirs?.add(dir);
    await expandWorkspaceDirectory(ctx, dir);
  }
}

export async function revealWorkspaceBreadcrumbDir(
  ctx: WorkspaceIoContext,
  dirPath: string,
  expandedDirs: Set<string>,
  refresh: () => Promise<void>,
): Promise<void> {
  if (!dirPath) return;
  const needsRootReset =
    ctx.host.directory !== '.' && !dirPath.startsWith(`${ctx.host.directory}/`);
  const wasFiles = ctx.host.tab === 'files';
  ctx.host.tab = 'files';
  if (needsRootReset) {
    ctx.host.directory = '.';
    ctx.host.treeEntries = [];
  }
  if (!wasFiles || needsRootReset || !ctx.host.treeEntries.length) await refresh();
  await ensureWorkspaceAncestorsLoaded(ctx, dirPath, expandedDirs, true);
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
  const diffScope = ctx.host.diffScope ?? 'working-tree';
  const baseRef = diffScope === 'branch' ? ctx.host.baseRef || undefined : undefined;
  const diffKey = diffEntryCacheKey(path, diffScope, baseRef);
  const hit = display === 'source' ? ctx.cache.reads.get(path) : ctx.cache.diffs.get(diffKey);
  if (hit) {
    if (display === 'source') {
      ctx.host.source = hit.value as NativeWorkspaceReadResult;
      ctx.host.diff = undefined;
    } else {
      ctx.host.diff = hit.value as NativeWorkspaceDiffResult;
      ctx.host.source = undefined;
    }
    ctx.host.loading = false;
    ctx.onFileOpened?.(path, display, false);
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
        ctx.cache.diffs.set(diffKey, incoming);
        if (ctx.isCurrentRevision(revision)) {
          ctx.host.diff = incoming;
          ctx.host.source = undefined;
          ctx.host.error = '';
        }
      };
      const result = await ctx.reads.read<NativeWorkspaceDiffResult>(
        Methods.NATIVE_SESSION_WORKSPACE_DIFF,
        workspaceParams(target, { path, ...scopeRpcExtra(diffScope, baseRef) }),
        apply,
      );
      apply(result);
    }
    const ok = ctx.isCurrentRevision(revision);
    if (ok) ctx.onFileOpened?.(path, display, false);
    return ok;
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

const changesRequestSeq = new WeakMap<WorkspaceHostState, number>();

function isChangesScopeCurrent(
  ctx: WorkspaceIoContext,
  diffScope: 'working-tree' | 'branch',
  baseRef: string | undefined,
  seq: number,
): boolean {
  if (changesRequestSeq.get(ctx.host) !== seq) return false;
  if (ctx.currentScope() !== ctx.scopeKey || (ctx.host.diffScope ?? 'working-tree') !== diffScope) {
    return false;
  }
  return !(diffScope === 'branch' && baseRef && ctx.host.baseRef && ctx.host.baseRef !== baseRef);
}

async function refreshChangesTab(ctx: WorkspaceIoContext, current: boolean): Promise<void> {
  const diffScope = ctx.host.diffScope ?? 'working-tree';
  const baseRef = diffScope === 'branch' ? ctx.host.baseRef || undefined : undefined;
  const seq = (changesRequestSeq.get(ctx.host) ?? 0) + 1;
  changesRequestSeq.set(ctx.host, seq);
  const apply = (incoming: NativeWorkspaceChangesResult) => {
    if (ctx.currentScope() !== ctx.scopeKey) return;
    ctx.cache.setChanges(incoming, Date.now(), diffScope, baseRef);
    if (diffScope === 'branch' && incoming.baseRef && incoming.baseRef !== baseRef) {
      ctx.cache.setChanges(incoming, Date.now(), 'branch', incoming.baseRef);
    }
    if (!isChangesScopeCurrent(ctx, diffScope, baseRef, seq)) return;
    ctx.host.changes = incoming;
    if (diffScope === 'branch' && incoming.baseRef) ctx.host.baseRef = incoming.baseRef;
    ctx.host.error = '';
  };
  const result = await ctx.reads.read<NativeWorkspaceChangesResult>(
    Methods.NATIVE_SESSION_WORKSPACE_CHANGES,
    workspaceParams(ctx.target, scopeRpcExtra(diffScope, baseRef)),
    apply,
    { current },
  );
  apply(result);
}

async function restoreStickyFile(
  ctx: WorkspaceIoContext,
  options: {
    background: boolean;
    fallbackToSourceIfUnchanged: boolean;
    expandedDirSet?: Set<string>;
    loadAncestors: boolean;
  },
): Promise<void> {
  if (
    options.loadAncestors &&
    ctx.host.tab === 'files' &&
    ctx.host.selected &&
    !ctx.host.externalPath
  ) {
    await ensureWorkspaceAncestorsLoaded(ctx, ctx.host.selected, options.expandedDirSet);
  }
  if (!ctx.host.selected) return;
  const display = resolveRestoredDisplay(ctx, options.fallbackToSourceIfUnchanged);
  await loadWorkspaceFile(ctx, {
    path: ctx.host.selected,
    display,
    target: ctx.target,
    line: ctx.host.line,
    background: options.background,
  });
}

export async function refreshWorkspaceTab(
  ctx: WorkspaceIoContext,
  options: {
    background?: boolean;
    force?: boolean;
    expandedDirs?: readonly string[];
    expandedDirSet?: Set<string>;
    fallbackToSourceIfUnchanged?: boolean;
  } = {},
): Promise<void> {
  const {
    background = false,
    force = false,
    expandedDirs = [],
    expandedDirSet,
    fallbackToSourceIfUnchanged = false,
  } = options;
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
    await restoreStickyFile(ctx, {
      background: false,
      fallbackToSourceIfUnchanged,
      expandedDirSet,
      loadAncestors: true,
    });
    return;
  }
  if (!background && cachedHit === 'miss') ctx.host.loading = true;
  ctx.host.error = '';
  let restoreSelected = false;
  try {
    if (ctx.host.tab === 'files') {
      await refreshFilesTab(ctx, revision, { background, force, expandedDirs });
      if (ctx.host.selected && !ctx.host.externalPath && isActive()) {
        await ensureWorkspaceAncestorsLoaded(ctx, ctx.host.selected, expandedDirSet);
      }
    } else {
      await refreshChangesTab(ctx, force);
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
    await restoreStickyFile(ctx, {
      background,
      fallbackToSourceIfUnchanged,
      expandedDirSet,
      loadAncestors: false,
    });
  }
}

function resolveRestoredDisplay(
  ctx: WorkspaceIoContext,
  fallbackToSourceIfUnchanged: boolean,
): 'source' | 'diff' {
  if (!fallbackToSourceIfUnchanged || ctx.host.display !== 'diff') return ctx.host.display;
  const changes = ctx.host.changes;
  if (!changes || changes.truncated) return ctx.host.display;
  return changes.files.some((entry) => entry.path === ctx.host.selected) ? 'diff' : 'source';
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
  const diffScope = ctx.host.diffScope ?? 'working-tree';
  const baseRef = diffScope === 'branch' ? ctx.host.baseRef || undefined : undefined;
  const cachedChanges = ctx.cache.getChanges(diffScope, baseRef);
  if (!cachedChanges) {
    const displayed = ctx.host.changes;
    const displayedScope = displayed?.scope ?? 'working-tree';
    const baseMismatch =
      diffScope === 'branch' &&
      Boolean(baseRef) &&
      Boolean(displayed?.baseRef) &&
      displayed?.baseRef !== baseRef;
    if (displayed && (displayedScope !== diffScope || baseMismatch)) {
      ctx.host.changes = {
        repository: displayed.repository,
        availableBaseRefs: displayed.availableBaseRefs,
        scope: diffScope,
        baseRef,
        files: [],
      };
    }
    return 'miss';
  }
  ctx.host.changes = cachedChanges.value;
  if (diffScope === 'branch' && cachedChanges.value.baseRef) {
    ctx.host.baseRef = cachedChanges.value.baseRef;
  }
  return isCacheEntryFresh(cachedChanges) ? 'fresh' : 'stale';
}
