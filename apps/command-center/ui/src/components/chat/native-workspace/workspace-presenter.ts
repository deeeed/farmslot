import { html, nothing } from 'lit';

import type {
  NativeWorkspaceChangesResult,
  NativeWorkspaceDiffResult,
  NativeWorkspaceDiffScope,
  NativeWorkspaceListResult,
  NativeWorkspaceReadResult,
} from '@farmslot/protocol';

import { type EditorId, getEditorOption, isLocalEditorHost } from '../../../utils/editor-links.js';
import type { DiffTestFilterController } from '../../shared/diff-test-filter-controller.js';
import { isTabularPath } from '../../shared/workspace-file-preview.js';
import { buildChangeTree, collectTreeDirPaths } from '../../workspace/change-tree-model.js';
import type { FileEntry } from '../../workspace/file-tree.js';
import type { RecentWorkspaceTab, TabInfo } from '../../workspace/tab-bar.js';

import { diffEntryCacheKey, type NativeWorkspaceCache } from './workspace-cache.js';
import {
  type ChangeRowItem,
  type ChangeStatusFilter,
  type ChangesViewMode,
  enrichChangeRowStats,
  filterChangesByStatus,
  renderChangesListContent,
  renderChangesToolbar,
  renderFilesNav,
} from './workspace-changes-nav.js';
import { getLoadedCsvPreviewRenderer, renderPendingCsvPreview } from './workspace-csv-loader.js';
import {
  isBinaryMediaPath,
  renderNativeWorkspaceSource,
  resolveSourceMediaKind,
  type WorkspaceHtmlView,
  type WorkspaceMediaBg,
  type WorkspaceMediaZoom,
  type WorkspaceSvgView,
} from './workspace-media.js';
import type { WorkspaceMediaState } from './workspace-media-controller.js';
import {
  renderPreviewToolbar,
  renderWorkspaceBody,
  renderWorkspaceHeader,
  type WorkspaceCsvView,
  type WorkspaceDiffLayout,
} from './workspace-renderers.js';
import {
  buildGitStatusMap,
  filterChangedFiles,
  filterFileTree,
  parseDiffStats,
} from './workspace-tree.js';

export interface WorkspacePresenterState {
  sessionId: string;
  executionNodeId: string;
  sessionCwd: string;
  sessionHost: string;
  tab: 'files' | 'changes';
  directory: string;
  listing?: NativeWorkspaceListResult;
  treeEntries: FileEntry[];
  changes?: NativeWorkspaceChangesResult;
  diffScope: NativeWorkspaceDiffScope;
  baseRef: string;
  changesViewMode: ChangesViewMode;
  statusFilter: ChangeStatusFilter;
  collapsedChangeDirs: ReadonlySet<string>;
  openTabs: readonly RecentWorkspaceTab[];
  selected: string;
  externalPath: string;
  source?: NativeWorkspaceReadResult;
  diff?: NativeWorkspaceDiffResult;
  display: 'source' | 'diff';
  diffLayout: WorkspaceDiffLayout;
  csvView: WorkspaceCsvView;
  line: number;
  markdownView: 'rendered' | 'raw';
  svgView: WorkspaceSvgView;
  htmlView: WorkspaceHtmlView;
  mediaBg: WorkspaceMediaBg;
  mediaZoom: WorkspaceMediaZoom;
  error: string;
  loading: boolean;
  filterQuery: string;
  sidebarCollapsed: boolean;
  navWidth: number;
  resizing: boolean;
  editor: EditorId;
  copiedPath: boolean;
  copiedCwd: boolean;
  readsError: string;
  readsStatus: string;
  cache?: NativeWorkspaceCache;
  testFilter: DiffTestFilterController;
  mediaState: WorkspaceMediaState;
  mediaTarget: {
    sessionId: string;
    executionNodeId: string;
    worker?: import('@farmslot/protocol').NativeWorkerControlTarget;
    scopeKey: string;
  };
  canOpenEditor: boolean;
}

export interface WorkspacePresenterActions {
  onSwitchTab: (tab: 'files' | 'changes') => void;
  onRetry: () => void;
  onRefresh: () => void;
  onCopyCwd: () => void;
  onCopyPath: (path?: string) => void;
  onOpenEditor: () => void;
  onSelectEditor: (id: EditorId) => void;
  onSelectDiffScope: (scope: NativeWorkspaceDiffScope) => void;
  onSelectBaseRef: (ref: string) => void;
  onSelectChangesViewMode: (mode: ChangesViewMode) => void;
  onSelectStatusFilter: (filter: ChangeStatusFilter) => void;
  onToggleCollapseAll: (folderPaths: readonly string[], allCollapsed: boolean) => void;
  onToggleChangeDir: (dirPath: string) => void;
  onParentDir: () => void;
  onOpenFile: (path: string, display: 'source' | 'diff') => void;
  onOpenPath: (path: string) => void;
  onOpenExternalPath: (path: string) => void;
  onExpandDir: (path: string) => void;
  onCollapseDir: (path: string) => void;
  onHoverStart: (path: string, display: 'source' | 'diff') => void;
  onHoverEnd: (path: string, display: 'source' | 'diff') => void;
  onSelectOpenTab: (tab: RecentWorkspaceTab) => void;
  onCloseOpenTab: (path: string) => void;
  onToggleSidebar: () => void;
  onSelectBreadcrumbDir: (dirPath: string) => void;
  onStepChange: (delta: -1 | 1, rows: ReadonlyArray<{ path: string }>) => void;
  onSelectDiffLayout: (layout: WorkspaceDiffLayout) => void;
  onSelectMarkdownView: (mode: 'rendered' | 'raw') => void;
  onSelectSvgView: (mode: WorkspaceSvgView) => void;
  onSelectHtmlView: (mode: WorkspaceHtmlView) => void;
  onSelectCsvView: (mode: WorkspaceCsvView) => void;
  onSelectMediaBg: (bg: WorkspaceMediaBg) => void;
  onSelectMediaZoom: (zoom: WorkspaceMediaZoom) => void;
  onRequestUpdate: () => void;
  onFilterInput: (value: string) => void;
  onFilterClear: () => void;
  onResizeStart: (event: MouseEvent) => void;
  onResizeKeyDown: (event: KeyboardEvent) => void;
  renderDiff: (diff: NativeWorkspaceDiffResult) => unknown;
}

export function computeEditorTargetMeta(params: {
  sessionHost: string;
  sessionCwd: string;
  externalPath?: string;
  selected: string;
  source?: NativeWorkspaceReadResult;
  line: number;
  editor?: EditorId;
  canOpenEditor: boolean;
}) {
  const isRemoteHost = !isLocalEditorHost(params.sessionHost);
  const activeExternal = params.externalPath?.trim() || '';
  const activePath = activeExternal || params.selected;
  const isExternal = Boolean(activeExternal || params.source?.externalSource);
  const activeEditor = getEditorOption(params.editor ?? 'cursor');
  const target = activePath
    ? `${activePath}${params.line > 0 ? `:${params.line}` : ''}`
    : params.sessionCwd || 'workspace';
  return {
    isRemoteHost,
    activePath,
    isExternal,
    canOpenEditor: params.canOpenEditor,
    editorLabel: activeEditor.label,
    editorTargetTitle: isRemoteHost
      ? `Open ${target} via SSH remote (${params.sessionHost})`
      : `Open ${target} in editor`,
  };
}

export function computeNextChangedFilePath(
  selected: string,
  delta: -1 | 1,
  rows: ReadonlyArray<{ path: string }>,
): string | undefined {
  if (rows.length === 0) return undefined;
  const currentIndex = rows.findIndex((row) => row.path === selected);
  const nextIndex = currentIndex < 0 ? (delta > 0 ? 0 : rows.length - 1) : currentIndex + delta;
  return rows[nextIndex]?.path;
}

function diffStatFor(state: WorkspacePresenterState, path: string) {
  const diffScope = state.diffScope ?? 'working-tree';
  const baseRef = diffScope === 'branch' ? state.baseRef || undefined : undefined;
  const cached = state.cache?.diffs.peek(diffEntryCacheKey(path, diffScope, baseRef))?.value.diff;
  return cached ? parseDiffStats(cached) : undefined;
}

function renderSourceContent(
  state: WorkspacePresenterState,
  actions: WorkspacePresenterActions,
  source: NativeWorkspaceReadResult,
) {
  const media = state.mediaState;
  const target = state.mediaTarget;
  const wantsCsvTable =
    !source.directory &&
    (state.csvView ?? 'table') === 'table' &&
    !(state.line > 0) &&
    isTabularPath(source.path);
  const csvRenderer = wantsCsvTable ? getLoadedCsvPreviewRenderer() : undefined;
  const csvPreview = wantsCsvTable
    ? csvRenderer
      ? csvRenderer({
          path: source.path,
          content: source.content,
          onSwitchRaw: () => actions.onSelectCsvView('raw'),
        })
      : renderPendingCsvPreview()
    : undefined;
  return renderNativeWorkspaceSource({
    source,
    line: state.line,
    markdownView: state.markdownView,
    svgView: state.svgView ?? 'preview',
    htmlView: state.htmlView ?? 'preview',
    csvPreview,
    bg: state.mediaBg ?? 'checker',
    zoom: state.mediaZoom ?? 'fit',
    rate: media.rate,
    duration: media.duration,
    dimensions: media.dimensions,
    loadError: media.loadError || undefined,
    resolveSrc: () => media.resolveSrc(target, source),
    onOpenEntry: (path) =>
      /^~?\//.test(path) ? actions.onOpenExternalPath(path) : actions.onOpenPath(path),
    onSelectBg: actions.onSelectMediaBg,
    onSelectZoom: actions.onSelectMediaZoom,
    onSelectHtmlView: actions.onSelectHtmlView,
    onDimensions: (width, height) => {
      media.dimensions = { width, height };
      media.markLoaded();
      actions.onRequestUpdate();
    },
    onSelectRate: (rate, el) => {
      media.rate = rate;
      if (el) el.playbackRate = rate;
      actions.onRequestUpdate();
    },
    onLoadedMetadata: (kind, el) => {
      if (Number.isFinite(el.duration) && el.duration > 0) media.duration = el.duration;
      if (kind === 'video') {
        const video = el as HTMLVideoElement;
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          media.dimensions = { width: video.videoWidth, height: video.videoHeight };
        }
      }
      media.markLoaded();
      actions.onRequestUpdate();
    },
    onLoadError: (message) => media.handleLoadError(target, source, message),
  });
}

function renderPreviewContent(state: WorkspacePresenterState, actions: WorkspacePresenterActions) {
  if (state.source) return renderSourceContent(state, actions, state.source);
  if (state.diff) {
    if (!state.diff.diff) {
      const refLabel = state.diffScope === 'branch' ? state.baseRef || state.changes?.baseRef : '';
      return html`<p class="empty">
        ${refLabel
          ? `No changes against ${refLabel} for this file.`
          : 'No changes against HEAD for this file.'}
      </p>`;
    }
    return actions.renderDiff(state.diff);
  }
  return html`<p class="empty">
    ${state.loading ? 'Loading workspace…' : 'Select a file to inspect.'}
  </p>`;
}

function renderWorkspaceNavContent(
  state: WorkspacePresenterState,
  actions: WorkspacePresenterActions,
  filter: string,
  visibleRows: readonly ChangeRowItem[],
  compactTree: ReturnType<typeof buildChangeTree<ChangeRowItem>>,
  hiddenCount: number,
) {
  if (state.tab === 'files') {
    return renderFilesNav({
      directory: state.directory,
      entries: filterFileTree(state.treeEntries ?? [], filter),
      gitStatus: buildGitStatusMap(state.changes),
      selected: state.selected,
      disableUrlSync: true,
      expandAll: Boolean(filter.trim()),
      truncated: state.listing?.truncated,
      onParentDir: actions.onParentDir,
      onSelectFile: (path) => actions.onOpenFile(path, 'source'),
      onExpandDir: actions.onExpandDir,
      onCollapseDir: actions.onCollapseDir,
      onHoverStart: (path) => actions.onHoverStart(path, 'source'),
      onHoverEnd: (path) => actions.onHoverEnd(path, 'source'),
      onCopyPath: (path) => actions.onCopyPath(path),
    });
  }
  return renderChangesListContent({
    hasChangesResult: Boolean(state.changes),
    rows: visibleRows,
    treeNodes: compactTree,
    totalCount: state.changes?.files.length ?? 0,
    hiddenCount,
    repository: state.changes?.repository,
    truncated: state.changes?.truncated,
    selected: state.selected,
    filterQuery: filter,
    statusFilter: state.statusFilter ?? 'all',
    viewMode: state.changesViewMode ?? 'tree',
    diffScope: state.diffScope ?? 'working-tree',
    baseRef: state.baseRef || state.changes?.baseRef,
    collapsedDirs: state.collapsedChangeDirs,
    diffStatFor: (path) => diffStatFor(state, path),
    onToggleDir: actions.onToggleChangeDir,
    onSelect: (path) => actions.onOpenFile(path, isBinaryMediaPath(path) ? 'source' : 'diff'),
    onHoverStart: (path) => actions.onHoverStart(path, isBinaryMediaPath(path) ? 'source' : 'diff'),
    onHoverEnd: (path) => actions.onHoverEnd(path, isBinaryMediaPath(path) ? 'source' : 'diff'),
  });
}

function renderWorkspacePreviewToolbar(
  state: WorkspacePresenterState,
  actions: WorkspacePresenterActions,
  meta: ReturnType<typeof computeEditorTargetMeta>,
  visibleRows: ReadonlyArray<{ path: string }>,
) {
  return renderPreviewToolbar({
    selected: meta.activePath,
    display: state.display,
    diffLayout: state.diffLayout ?? 'unified',
    line: state.line,
    markdownView: state.markdownView,
    svgView: state.svgView ?? 'preview',
    csvView: state.csvView ?? 'table',
    sidebarCollapsed: state.sidebarCollapsed,
    copiedPath: state.copiedPath,
    isExternal: meta.isExternal,
    externalSource: state.source?.externalSource,
    editorLabel: meta.editorLabel,
    canOpenEditor: meta.canOpenEditor,
    editorTargetTitle: meta.editorTargetTitle,
    sourceContent: state.source?.content,
    sourceMediaKind: resolveSourceMediaKind(state.source),
    sourceMimeType: state.source?.mimeType,
    sourceSizeBytes: state.source?.sizeBytes,
    diffStat: state.diff?.diff ? parseDiffStats(state.diff.diff) : undefined,
    changeStepIndex: visibleRows.findIndex((row) => row.path === state.selected),
    changeStepTotal: visibleRows.length,
    onToggleSidebar: actions.onToggleSidebar,
    onCopyPath: () => actions.onCopyPath(),
    onOpenEditor: actions.onOpenEditor,
    onSelectBreadcrumbDir: actions.onSelectBreadcrumbDir,
    onStepChange: (delta) => actions.onStepChange(delta, visibleRows),
    onSelectDisplay: (display) => actions.onOpenFile(state.selected, display),
    onSelectDiffLayout: actions.onSelectDiffLayout,
    onSelectMarkdownView: actions.onSelectMarkdownView,
    onSelectSvgView: actions.onSelectSvgView,
    onSelectCsvView: actions.onSelectCsvView,
  });
}

function renderOpenTabBar(
  state: WorkspacePresenterState,
  actions: WorkspacePresenterActions,
  activePath: string,
) {
  if (state.openTabs.length === 0) return nothing;
  const tabBarItems: TabInfo[] = state.openTabs.map((tab) => ({
    path: tab.path,
    type: tab.display === 'diff' ? 'diff' : 'file',
    pinned: true,
  }));
  return html`<tab-bar
    data-testid="workspace-open-tabs"
    .tabs=${tabBarItems}
    .activeTab=${activePath}
    @tab-select=${(e: CustomEvent<{ path: string }>) => {
      const tab = state.openTabs.find((entry) => entry.path === e.detail.path);
      if (tab) actions.onSelectOpenTab(tab);
    }}
    @tab-close=${(e: CustomEvent<{ path: string }>) => actions.onCloseOpenTab(e.detail.path)}
  ></tab-bar>`;
}

export function renderNativeWorkspaceView(
  state: WorkspacePresenterState,
  actions: WorkspacePresenterActions,
) {
  const changeSplit = state.testFilter.split(
    (state.changes?.files ?? []).map((file) => ({
      ...file,
      additions: file.additions ?? 0,
      deletions: file.deletions ?? 0,
      hasStats: file.additions !== undefined || file.deletions !== undefined,
    })),
  );
  const filter = state.filterQuery ?? '';
  const visibleRows = filterChangedFiles(
    filterChangesByStatus(
      changeSplit.visible.map((file) =>
        file.hasStats
          ? {
              path: file.path,
              status: file.status,
              additions: file.additions,
              deletions: file.deletions,
            }
          : { path: file.path, status: file.status },
      ),
      state.statusFilter ?? 'all',
    ),
    filter,
  );
  const compactTree = buildChangeTree(
    enrichChangeRowStats(visibleRows, (path) => diffStatFor(state, path)),
    { compact: true },
  );
  const folderPaths = collectTreeDirPaths(compactTree);
  const allCollapsed =
    folderPaths.length > 0 && folderPaths.every((dir) => state.collapsedChangeDirs.has(dir));
  const meta = computeEditorTargetMeta(state);
  const errorText = state.error || state.readsError;
  const statusText =
    state.readsStatus && !state.readsError && state.readsStatus !== errorText
      ? state.readsStatus
      : '';
  const changesToolbar =
    state.tab === 'changes'
      ? renderChangesToolbar({
          repository: state.changes?.repository,
          diffScope: state.diffScope ?? 'working-tree',
          baseRef: state.baseRef || state.changes?.baseRef || '',
          availableBaseRefs: state.changes?.availableBaseRefs ?? [],
          viewMode: state.changesViewMode ?? 'tree',
          statusFilter: state.statusFilter ?? 'all',
          allCollapsed,
          hasFolders: folderPaths.length > 0,
          onSelectDiffScope: actions.onSelectDiffScope,
          onSelectBaseRef: actions.onSelectBaseRef,
          onSelectViewMode: actions.onSelectChangesViewMode,
          onSelectStatusFilter: actions.onSelectStatusFilter,
          onToggleCollapseAll: () => actions.onToggleCollapseAll(folderPaths, allCollapsed),
        })
      : nothing;

  return html`
    ${renderWorkspaceHeader({
      tab: state.tab,
      changeCount: state.changes?.files.length ?? 0,
      hasReadError: Boolean(state.readsError),
      canOpenEditor: meta.canOpenEditor,
      isRemoteHost: meta.isRemoteHost,
      editor: state.editor ?? 'cursor',
      editorTargetTitle: meta.editorTargetTitle,
      sessionCwd: state.sessionCwd,
      copiedCwd: state.copiedCwd,
      onCopyCwd: actions.onCopyCwd,
      testFilterControls:
        state.tab === 'changes' ? state.testFilter.renderControls(changeSplit.summary) : nothing,
      onSwitchTab: actions.onSwitchTab,
      onRetry: actions.onRetry,
      onRefresh: actions.onRefresh,
      onOpenEditor: actions.onOpenEditor,
      onSelectEditor: actions.onSelectEditor,
    })}
    ${statusText ? html`<p class="ws-scope" role="status">${statusText}</p>` : nothing}
    ${errorText ? html`<div class="error" role="alert">${errorText}</div>` : nothing}
    ${renderWorkspaceBody({
      tab: state.tab,
      sidebarCollapsed: state.sidebarCollapsed,
      navWidth: state.navWidth ?? 240,
      resizing: state.resizing,
      filterQuery: filter,
      changesToolbar,
      navContent: renderWorkspaceNavContent(
        state,
        actions,
        filter,
        visibleRows,
        compactTree,
        changeSplit.hiddenCount,
      ),
      openTabsStrip: renderOpenTabBar(state, actions, meta.activePath),
      previewToolbar: renderWorkspacePreviewToolbar(state, actions, meta, visibleRows),
      previewContent: renderPreviewContent(state, actions),
      onFilterInput: actions.onFilterInput,
      onFilterClear: actions.onFilterClear,
      onResizeStart: actions.onResizeStart,
      onResizeKeyDown: actions.onResizeKeyDown,
    })}
  `;
}
