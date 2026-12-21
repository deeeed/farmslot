import { html, nothing } from 'lit';

import type {
  NativeWorkerControlTarget,
  NativeWorkspaceChangesResult,
  NativeWorkspaceDiffResult,
  NativeWorkspaceDiffScope,
  NativeWorkspaceListResult,
  NativeWorkspaceReadResult,
} from '@farmslot/protocol';

import './workspace-terminal.js';

import { type EditorId, writePreferredEditor } from '../../../utils/editor-links.js';
import type { DiffTestFilterController } from '../../shared/diff-test-filter-controller.js';
import type { FileEntry } from '../../workspace/file-tree.js';
import type { RecentWorkspaceTab } from '../../workspace/tab-bar.js';

import type { NativeWorkspaceCache } from './workspace-cache.js';
import type { ChangeStatusFilter, ChangesViewMode } from './workspace-changes-nav.js';
import {
  requestWorkspaceExpand,
  type WorkspaceExpandControl,
} from './workspace-chrome-controls.js';
import {
  computeEditorTargetMeta,
  computeNextChangedFilePath,
  type WorkspaceTab,
} from './workspace-effects.js';
import {
  isBinaryMediaPath,
  type WorkspaceHtmlView,
  type WorkspaceMediaBg,
  type WorkspaceMediaZoom,
  type WorkspaceSvgView,
} from './workspace-media.js';
import type { WorkspaceMediaState } from './workspace-media-controller.js';
import { renderNativeWorkspaceView, type WorkspacePresenterState } from './workspace-presenter.js';
import {
  renderWorkspaceHeader,
  type WorkspaceCsvView,
  type WorkspaceDiffLayout,
} from './workspace-renderers.js';

export interface NativeWorkspaceViewHost {
  sessionId: string;
  executionNodeId: string;
  sessionCwd: string;
  sessionHost: string;
  worker?: NativeWorkerControlTarget;
  tab: WorkspaceTab;
  directory: string;
  listing?: NativeWorkspaceListResult;
  treeEntries: FileEntry[];
  changes?: NativeWorkspaceChangesResult;
  diffScope: NativeWorkspaceDiffScope;
  baseRef: string;
  changesViewMode: ChangesViewMode;
  statusFilter: ChangeStatusFilter;
  collapsedChangeDirs: Set<string>;
  openTabs: RecentWorkspaceTab[];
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
  expandable?: boolean;
  expanded?: boolean;
  navWidth: number;
  resizing: boolean;
  editor: EditorId;
  copiedPath: boolean;
  copiedCwd: boolean;
  disableUrlSync: boolean;
  reads: { error: string; status: string; retry(): Promise<unknown> };
  testFilter: DiffTestFilterController;
  readonly renderRoot: HTMLElement | DocumentFragment;
  requestUpdate(): void;
  dispatchEvent(event: Event): boolean;
  openPath(path: string): Promise<void>;
  openExternalPath(path: string): Promise<void>;
}

export interface NativeWorkspaceHostHandlers {
  cache?: NativeWorkspaceCache;
  mediaState: WorkspaceMediaState;
  mediaTarget: WorkspacePresenterState['mediaTarget'];
  canOpenEditor: boolean;
  switchTab(tab: WorkspaceTab): void;
  refresh(options?: { force?: boolean }): Promise<void>;
  copyCwd(): Promise<void>;
  copyPath(path?: string): Promise<void>;
  openInEditor(): void;
  selectDiffScope(scope: NativeWorkspaceDiffScope): void;
  selectBaseRef(ref: string): void;
  toggleCollapseAllChangeDirs(dirs: readonly string[], allCollapsed: boolean): void;
  toggleCollapsedChangeDir(dirPath: string): void;
  goToParentDir(): void;
  openFile(path: string, display: 'source' | 'diff'): Promise<boolean>;
  expandDir(path: string): void;
  collapseDir(path: string): void;
  schedulePrefetch(path: string, display: 'source' | 'diff'): void;
  cancelPrefetch(path: string, display: 'source' | 'diff'): void;
  selectOpenTab(tab: RecentWorkspaceTab): Promise<void>;
  closeOpenTab(path: string): void;
  revealBreadcrumbDir(dirPath: string): Promise<void>;
  startResize(event: MouseEvent): void;
  handleResizeKeyDown(event: KeyboardEvent): void;
  renderDiff(diff: NativeWorkspaceDiffResult): unknown;
}

function expandControl(host: NativeWorkspaceViewHost): WorkspaceExpandControl | undefined {
  if (!host.expandable) return undefined;
  return {
    expandable: true,
    expanded: Boolean(host.expanded),
    onToggle: () => requestWorkspaceExpand(host, Boolean(host.expanded)),
  };
}

function selectEditor(host: NativeWorkspaceViewHost, id: EditorId): void {
  host.editor = id;
  writePreferredEditor(id);
}

/** The shared header over the chat's live tmux panes; file reads and their errors stay hidden. */
function renderTerminalTab(host: NativeWorkspaceViewHost, handlers: NativeWorkspaceHostHandlers) {
  const meta = computeEditorTargetMeta({ ...host, canOpenEditor: handlers.canOpenEditor });
  return html`${renderWorkspaceHeader({
      tab: 'terminal',
      changeCount: host.changes?.files.length ?? 0,
      hasReadError: false,
      canOpenEditor: meta.canOpenEditor,
      isRemoteHost: meta.isRemoteHost,
      editor: host.editor ?? 'cursor',
      editorTargetTitle: meta.editorTargetTitle,
      sessionCwd: host.sessionCwd,
      copiedCwd: Boolean(host.copiedCwd),
      onCopyCwd: () => void handlers.copyCwd(),
      testFilterControls: nothing,
      expandControl: expandControl(host),
      onSwitchTab: (tab) => handlers.switchTab(tab),
      onRetry: () => void host.reads.retry(),
      onRefresh: () => {
        host.renderRoot.querySelector('workspace-terminal')?.refresh();
        void handlers.refresh({ force: true });
      },
      onOpenEditor: () => handlers.openInEditor(),
      onSelectEditor: (id) => selectEditor(host, id),
    })}<workspace-terminal
      data-testid="workspace-terminal"
      .sessionId=${host.sessionId}
      .executionNodeId=${host.executionNodeId}
      .sessionCwd=${host.sessionCwd}
      .disableUrlSync=${Boolean(host.disableUrlSync)}
    ></workspace-terminal>`;
}

export function renderWorkspaceHost(
  host: NativeWorkspaceViewHost,
  handlers: NativeWorkspaceHostHandlers,
) {
  if (host.tab === 'terminal') return renderTerminalTab(host, handlers);
  return renderNativeWorkspaceView(
    {
      sessionId: host.sessionId,
      executionNodeId: host.executionNodeId,
      sessionCwd: host.sessionCwd,
      sessionHost: host.sessionHost,
      tab: host.tab,
      directory: host.directory,
      listing: host.listing,
      treeEntries: host.treeEntries ?? [],
      changes: host.changes,
      diffScope: host.diffScope ?? 'working-tree',
      baseRef: host.baseRef ?? '',
      changesViewMode: host.changesViewMode ?? 'tree',
      statusFilter: host.statusFilter ?? 'all',
      collapsedChangeDirs: host.collapsedChangeDirs ?? new Set<string>(),
      openTabs: host.openTabs ?? [],
      selected: host.selected,
      externalPath: host.externalPath ?? '',
      source: host.source,
      diff: host.diff,
      display: host.display,
      diffLayout: host.diffLayout ?? 'unified',
      csvView: host.csvView ?? 'table',
      line: host.line,
      markdownView: host.markdownView,
      svgView: host.svgView ?? 'preview',
      htmlView: host.htmlView ?? 'preview',
      mediaBg: host.mediaBg ?? 'checker',
      mediaZoom: host.mediaZoom ?? 'fit',
      error: host.error,
      loading: host.loading,
      filterQuery: host.filterQuery ?? '',
      sidebarCollapsed: Boolean(host.sidebarCollapsed),
      expandControl: expandControl(host),
      navWidth: host.navWidth ?? 240,
      resizing: Boolean(host.resizing),
      editor: host.editor ?? 'cursor',
      copiedPath: Boolean(host.copiedPath),
      copiedCwd: Boolean(host.copiedCwd),
      readsError: host.reads.error,
      readsStatus: host.reads.status,
      cache: handlers.cache,
      testFilter: host.testFilter,
      mediaState: handlers.mediaState,
      mediaTarget: handlers.mediaTarget,
      canOpenEditor: handlers.canOpenEditor,
    },
    {
      onSwitchTab: (tab) => handlers.switchTab(tab),
      onRetry: () => void host.reads.retry(),
      onRefresh: () => void handlers.refresh({ force: true }),
      onCopyCwd: () => void handlers.copyCwd(),
      onCopyPath: (path) => void handlers.copyPath(path),
      onOpenEditor: () => handlers.openInEditor(),
      onSelectEditor: (id) => selectEditor(host, id),
      onSelectDiffScope: (scope) => handlers.selectDiffScope(scope),
      onSelectBaseRef: (ref) => handlers.selectBaseRef(ref),
      onSelectChangesViewMode: (mode) => (host.changesViewMode = mode),
      onSelectStatusFilter: (filter) => (host.statusFilter = filter),
      onToggleCollapseAll: (dirs, allCollapsed) =>
        handlers.toggleCollapseAllChangeDirs(dirs, allCollapsed),
      onToggleChangeDir: (dirPath) => handlers.toggleCollapsedChangeDir(dirPath),
      onParentDir: () => handlers.goToParentDir(),
      onOpenFile: (path, display) => void handlers.openFile(path, display),
      onOpenPath: (path) => void host.openPath(path),
      onOpenExternalPath: (path) => void host.openExternalPath(path),
      onExpandDir: (path) => handlers.expandDir(path),
      onCollapseDir: (path) => handlers.collapseDir(path),
      onHoverStart: (path, display) => handlers.schedulePrefetch(path, display),
      onHoverEnd: (path, display) => handlers.cancelPrefetch(path, display),
      onSelectOpenTab: (tab) => void handlers.selectOpenTab(tab),
      onCloseOpenTab: (path) => handlers.closeOpenTab(path),
      onToggleSidebar: () => (host.sidebarCollapsed = !host.sidebarCollapsed),
      onSelectBreadcrumbDir: (dirPath) => void handlers.revealBreadcrumbDir(dirPath),
      onStepChange: (delta, rows) => {
        const next = computeNextChangedFilePath(host.selected, delta, rows);
        if (next) void handlers.openFile(next, isBinaryMediaPath(next) ? 'source' : 'diff');
      },
      onSelectDiffLayout: (layout) => (host.diffLayout = layout),
      onSelectMarkdownView: (mode) => (host.markdownView = mode),
      onSelectSvgView: (mode) => (host.svgView = mode),
      onSelectHtmlView: (mode) => (host.htmlView = mode),
      onSelectCsvView: (mode) => (host.csvView = mode),
      onSelectMediaBg: (bg) => (host.mediaBg = bg),
      onSelectMediaZoom: (zoom) => (host.mediaZoom = zoom),
      onRequestUpdate: () => host.requestUpdate(),
      onFilterInput: (value) => (host.filterQuery = value),
      onFilterClear: () => (host.filterQuery = ''),
      onResizeStart: (e) => handlers.startResize(e),
      onResizeKeyDown: (e) => handlers.handleResizeKeyDown(e),
      renderDiff: (diff) => handlers.renderDiff(diff),
    },
  );
}
