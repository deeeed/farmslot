import { LitElement } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type {
  NativeWorkerControlTarget,
  NativeWorkspaceChangesResult,
  NativeWorkspaceDiffResult,
  NativeWorkspaceDiffScope,
  NativeWorkspaceListResult,
  NativeWorkspaceReadResult,
} from '@farmslot/protocol';

import '../diff-viewer/pierre-views.js';
import '../workspace/file-tree.js';

import { gateway } from '../../gateway-client.js';
import { copyTextToClipboard } from '../../utils/clipboard.js';
import { onHighlighterReady } from '../../utils/code-highlight.js';
import { diffSelectionHandOff } from '../../utils/diff-test-filter.js';
import { type EditorId, openEditorUrl, readPreferredEditor } from '../../utils/editor-links.js';
import {
  readNativeWorkspaceNavWidth,
  writeNativeWorkspaceNavWidth,
} from '../../utils/ui-preferences-storage.js';
import { ViewStateBindings } from '../../utils/view-state.js';
import { DiffTestFilterController } from '../shared/diff-test-filter-controller.js';
import type { FileEntry } from '../workspace/file-tree.js';
import { WorkspaceReads } from '../workspace/workspace-reads.js';

import {
  type ChangeStatusFilter,
  type ChangesViewMode,
  readCollapsedChangeDirs,
  writeCollapsedChangeDirs,
} from './native-workspace/changes-tree.js';
import {
  diffEntryCacheKey,
  isCacheEntryFresh,
  NativeWorkspaceCache,
  nativeWorkspaceScopeKey,
} from './native-workspace/workspace-cache.js';
import { loadCsvPreviewRenderer } from './native-workspace/workspace-csv-loader.js';
import {
  createWorkspaceBindings,
  HoverPrefetchScheduler,
  nextNavWidthForKey,
  resolveWorkspaceEditorUrl,
  type SplitResizeSession,
  startSplitResize,
} from './native-workspace/workspace-effects.js';
import { renderWorkspaceHost } from './native-workspace/workspace-host-adapter.js';
import {
  ensureWorkspaceAncestorsLoaded,
  expandWorkspaceDirectory,
  loadWorkspaceFile,
  type NativeSessionApi,
  type NativeSessionCommand,
  openExternalWorkspacePath,
  openWorkspacePath,
  prefetchWorkspaceEntry,
  refreshWorkspaceTab,
  resetWorkspaceHostData,
  type WorkspaceIoContext,
  type WorkspaceReadHandle,
} from './native-workspace/workspace-io.js';
import {
  nativeWorkspaceMediaStyles,
  type WorkspaceHtmlView,
  type WorkspaceMediaBg,
  type WorkspaceMediaZoom,
  type WorkspaceSvgView,
} from './native-workspace/workspace-media.js';
import { WorkspaceMediaState } from './native-workspace/workspace-media-controller.js';
import { computeEditorTargetMeta } from './native-workspace/workspace-presenter.js';
import type {
  WorkspaceCsvView,
  WorkspaceDiffLayout,
} from './native-workspace/workspace-preview-bar.js';
import { nativeWorkspaceStyles } from './native-workspace/workspace-styles.js';
import { nativeWorkspaceUxStyles } from './native-workspace/workspace-styles-ux.js';
import {
  closeOpenWorkspaceTab,
  type OpenWorkspaceTab,
  recordOpenWorkspaceTab,
} from './native-workspace/workspace-tabs.js';
import { isMarkdownPath, isTabularFilePath } from './native-workspace/workspace-tree.js';

export type { NativeSessionApi, NativeSessionCommand };

const LIVE_REFRESH_DEBOUNCE_MS = 400;

@customElement('native-workspace')
export class NativeWorkspace extends LitElement {
  @property() sessionId = '';
  @property() executionNodeId = 'local';
  @property() sessionCwd = '';
  @property() sessionHost = '';
  @property({ type: Number }) refreshToken = 0;
  @property({ type: Boolean }) disableUrlSync = false;
  @property({ attribute: false }) api: NativeSessionApi = gateway;
  @property({ attribute: false }) worker?: NativeWorkerControlTarget;
  @state() tab: 'files' | 'changes' = 'changes';
  @state() directory = '.';
  @state() listing?: NativeWorkspaceListResult;
  @state() treeEntries: FileEntry[] = [];
  @state() changes?: NativeWorkspaceChangesResult;
  @state() diffScope: NativeWorkspaceDiffScope = 'working-tree';
  @state() baseRef = '';
  @state() changesViewMode: ChangesViewMode = 'tree';
  @state() statusFilter: ChangeStatusFilter = 'all';
  @state() collapsedChangeDirs = new Set<string>();
  @state() openTabs: OpenWorkspaceTab[] = [];
  @state() selected = '';
  @state() externalPath = '';
  @state() source?: NativeWorkspaceReadResult;
  @state() diff?: NativeWorkspaceDiffResult;
  @state() display: 'source' | 'diff' = 'diff';
  @state() diffLayout: WorkspaceDiffLayout = 'unified';
  @state() csvView: WorkspaceCsvView = 'table';
  @state() line = 0;
  @state() markdownView: 'rendered' | 'raw' = 'rendered';
  @state() svgView: WorkspaceSvgView = 'preview';
  @state() htmlView: WorkspaceHtmlView = 'preview';
  @state() mediaBg: WorkspaceMediaBg = 'checker';
  @state() mediaZoom: WorkspaceMediaZoom = 'fit';
  @state() error = '';
  @state() loading = false;
  @state() filterQuery = '';
  @state() sidebarCollapsed = false;
  @state() navWidth = readNativeWorkspaceNavWidth();
  @state() resizing = false;
  @state() editor: EditorId = readPreferredEditor() ?? 'cursor';
  @state() editorMenuOpen = false;
  @state() copiedPath = false;
  @state() copiedCwd = false;
  private revision = 0;
  private mediaState?: WorkspaceMediaState;
  private cache?: NativeWorkspaceCache;
  private prefetchScheduler?: HoverPrefetchScheduler;
  private resizeSession?: SplitResizeSession;
  private liveRefreshTimer?: ReturnType<typeof setTimeout>;
  private copiedTimer?: ReturnType<typeof setTimeout>;
  private copiedCwdTimer?: ReturnType<typeof setTimeout>;
  private stopHighlightListener?: () => void;
  private expandedDirs?: Set<string>;
  private readonly closeEditorMenuOnWindow = () => {
    if (this.editorMenuOpen) this.editorMenuOpen = false;
  };
  private readonly closeEditorMenuOnKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && this.editorMenuOpen) this.editorMenuOpen = false;
  };

  readonly reads: WorkspaceReadHandle = new WorkspaceReads(
    this,
    () => {},
    undefined,
    () => {
      this.revision++;
      resetWorkspaceHostData(this, this.cache);
    },
  );
  readonly prefetchReads: WorkspaceReadHandle = new WorkspaceReads(this);
  readonly testFilter = new DiffTestFilterController(this, {
    onChange: () => this.leaveHiddenFile(),
  });
  private readonly displayChoices = new ViewStateBindings(
    this,
    createWorkspaceBindings({
      isDisabled: () => this.disableUrlSync,
      getTab: () => this.tab,
      setTab: (v) => (this.tab = v),
      getDirectory: () => this.directory,
      setDirectory: (v) => (this.directory = v),
      getFile: () => this.externalPath || this.selected,
      setFile: (v) => {
        this.externalPath = '';
        this.selected = v;
      },
      getLine: () => (this.externalPath || this.selected ? this.line : 0),
      setLine: (v) => (this.line = v),
      getDisplay: () => this.display,
      setDisplay: (v) => (this.display = v),
      getMarkdownView: () => this.markdownView,
      setMarkdownView: (v) => (this.markdownView = v),
    }),
    () => {
      if (!this.disableUrlSync && this.hasUpdated && this.sessionId) void this.refresh();
    },
  );

  static styles = [nativeWorkspaceStyles, nativeWorkspaceUxStyles, nativeWorkspaceMediaStyles];

  private getCache(): NativeWorkspaceCache {
    const cache = (this.cache ??= new NativeWorkspaceCache());
    cache.ensureScope(this.scopeKey());
    return cache;
  }

  private scopeKey(): string {
    return nativeWorkspaceScopeKey(this.sessionId, this.executionNodeId, this.worker);
  }

  private ioContext(): WorkspaceIoContext {
    return {
      host: this,
      reads: this.reads,
      prefetchReads: this.prefetchReads,
      cache: this.getCache(),
      target: {
        sessionId: this.sessionId,
        executionNodeId: this.executionNodeId,
        worker: this.worker,
      },
      scopeKey: this.scopeKey(),
      nextRevision: () => ++this.revision,
      isCurrentRevision: (rev) => rev === this.revision,
      currentScope: () => this.scopeKey(),
      onFileOpened: (path, display, external) => {
        this.openTabs = recordOpenWorkspaceTab(this.openTabs ?? [], { path, display, external });
      },
    };
  }

  private getMediaState(): WorkspaceMediaState {
    return (this.mediaState ??= new WorkspaceMediaState(this));
  }

  private mediaTarget() {
    return {
      sessionId: this.sessionId,
      executionNodeId: this.executionNodeId,
      worker: this.worker,
      scopeKey: this.scopeKey(),
    };
  }

  protected override willUpdate() {
    this.getMediaState().sync(this.mediaTarget(), this.source);
    if (
      this.source &&
      !this.source.directory &&
      this.display === 'source' &&
      (this.csvView ?? 'table') === 'table' &&
      !(this.line > 0) &&
      isTabularFilePath(this.source.path)
    ) {
      loadCsvPreviewRenderer(() => this.requestUpdate());
    }
  }

  protected updated(changed: Map<string, unknown>) {
    const scopeChanged =
      changed.has('sessionId') ||
      changed.has('executionNodeId') ||
      (changed.has('worker') &&
        JSON.stringify(changed.get('worker')) !== JSON.stringify(this.worker));
    if (scopeChanged) {
      if (this.liveRefreshTimer !== undefined) {
        clearTimeout(this.liveRefreshTimer);
        this.liveRefreshTimer = undefined;
      }
      this.reads.clear();
      this.prefetchReads?.clear();
      this.prefetchScheduler?.cancel();
      this.expandedDirs?.clear();
      this.diffScope = 'working-tree';
      this.baseRef = '';
      this.statusFilter = 'all';
      this.openTabs = [];
      this.editorMenuOpen = false;
      this.collapsedChangeDirs = readCollapsedChangeDirs(this.scopeKey());
      this.revision++;
      resetWorkspaceHostData(this, this.cache);
      this.displayChoices.restore();
      if (this.sessionId) void this.refresh();
      return;
    }
    if (
      changed.has('refreshToken') &&
      changed.get('refreshToken') !== undefined &&
      this.refreshToken > 0 &&
      this.sessionId
    ) {
      this.getCache().invalidateForLiveEdit();
      if (this.liveRefreshTimer !== undefined) clearTimeout(this.liveRefreshTimer);
      this.liveRefreshTimer = setTimeout(() => {
        this.liveRefreshTimer = undefined;
        if (this.sessionId) void this.refresh({ background: true });
      }, LIVE_REFRESH_DEBOUNCE_MS);
    }
  }

  connectedCallback() {
    super.connectedCallback();
    this.collapsedChangeDirs = readCollapsedChangeDirs(this.scopeKey());
    if (typeof window !== 'undefined') {
      window.addEventListener('click', this.closeEditorMenuOnWindow);
      window.addEventListener('keydown', this.closeEditorMenuOnKey);
    }
    this.stopHighlightListener ??= onHighlighterReady(() => {
      if (this.markdownView === 'rendered' && isMarkdownPath(this.source?.path ?? ''))
        this.requestUpdate();
    });
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.revision++;
    this.prefetchScheduler?.cancel();
    this.resizeSession?.cancel();
    this.resizeSession = undefined;
    if (typeof window !== 'undefined') {
      window.removeEventListener('click', this.closeEditorMenuOnWindow);
      window.removeEventListener('keydown', this.closeEditorMenuOnKey);
    }
    if (this.liveRefreshTimer !== undefined) clearTimeout(this.liveRefreshTimer);
    if (this.copiedTimer !== undefined) clearTimeout(this.copiedTimer);
    if (this.copiedCwdTimer !== undefined) clearTimeout(this.copiedCwdTimer);
    this.mediaState?.dispose();
    this.stopHighlightListener?.();
    this.stopHighlightListener = undefined;
  }

  private async refresh(
    options: { background?: boolean; force?: boolean; fallbackToSourceIfUnchanged?: boolean } = {},
  ) {
    const io = this.ioContext();
    const selected = this.selected || this.externalPath || '';
    const external = !options.background && (selected.startsWith('/') || selected.startsWith('~/'));
    const line = this.line;
    if (external) {
      this.externalPath = selected;
      this.selected = '';
    }
    const expandedDirSet = (this.expandedDirs ??= new Set());
    const refreshing = refreshWorkspaceTab(io, {
      ...options,
      expandedDirs: [...expandedDirSet],
      expandedDirSet,
    });
    const revision = this.revision;
    await refreshing;
    if (external && io.currentScope() === io.scopeKey && io.isCurrentRevision(revision)) {
      await this.openExternalPath(selected, line);
    }
  }

  async openPath(path: string, line = 0) {
    return openWorkspacePath(this.ioContext(), path, line);
  }

  async openExternalPath(path: string, line = 0) {
    return openExternalWorkspacePath(this.ioContext(), path, line);
  }

  private openFile(
    path: string,
    display: 'source' | 'diff',
    sessionId = this.sessionId,
    executionNodeId = this.executionNodeId,
    line = 0,
  ) {
    return loadWorkspaceFile(this.ioContext(), {
      path,
      display,
      target: { sessionId, executionNodeId, worker: this.worker },
      line,
    });
  }

  private schedulePrefetch(path: string, display: 'source' | 'diff') {
    if (!this.sessionId || !path || path === this.selected) return;
    const cache = this.getCache();
    const diffScope = this.diffScope ?? 'working-tree';
    const baseRef = diffScope === 'branch' ? this.baseRef || undefined : undefined;
    const diffKey = diffEntryCacheKey(path, diffScope, baseRef);
    if (
      isCacheEntryFresh(display === 'source' ? cache.reads.peek(path) : cache.diffs.peek(diffKey))
    )
      return;
    const scopeKey = this.scopeKey();
    const target = {
      sessionId: this.sessionId,
      executionNodeId: this.executionNodeId,
      worker: this.worker,
    };
    const key = display === 'diff' ? `${display}:${diffKey}` : `${display}:${path}`;
    (this.prefetchScheduler ??= new HoverPrefetchScheduler()).schedule(key, () => {
      void prefetchWorkspaceEntry({
        reads: this.prefetchReads ?? this.reads,
        cache,
        target,
        path,
        display,
        scopeKey,
        currentScope: () => this.scopeKey(),
        diffScope,
        baseRef,
      });
    });
  }

  private cancelPrefetch(path: string, display: 'source' | 'diff') {
    const key =
      display === 'diff'
        ? `diff:${diffEntryCacheKey(path, this.diffScope, this.baseRef || undefined)}`
        : `source:${path}`;
    this.prefetchScheduler?.cancel(key);
  }

  private leaveHiddenFile() {
    if (this.tab !== 'changes' || !this.selected || !this.testFilter.hides(this.selected)) return;
    const visible = this.testFilter.split(
      (this.changes?.files ?? []).map((file) => ({ ...file, additions: 0, deletions: 0 })),
    ).visible;
    const handOff = diffSelectionHandOff(
      visible,
      this.selected,
      Boolean(this.diff || this.source) || this.loading,
    );
    if (handOff.kind === 'select') void this.openFile(handOff.path, 'diff');
    else if (handOff.kind === 'clear') {
      this.revision++;
      this.selected = '';
      this.source = undefined;
      this.diff = undefined;
      this.loading = false;
    }
  }

  private switchTab(tab: 'files' | 'changes') {
    if (this.tab === tab) return;
    this.reads.clear();
    this.tab = tab;
    if (
      tab === 'files' &&
      this.selected &&
      !this.externalPath &&
      this.directory !== '.' &&
      !this.selected.startsWith(`${this.directory}/`)
    ) {
      this.directory = '.';
      this.treeEntries = [];
    }
    void this.refresh({ fallbackToSourceIfUnchanged: true });
  }

  private selectDiffScope(scope: NativeWorkspaceDiffScope) {
    if (this.diffScope === scope) return;
    this.diffScope = scope;
    if (scope === 'branch' && !this.baseRef && this.changes?.availableBaseRefs?.length) {
      this.baseRef = this.changes.availableBaseRefs[0];
    }
    void this.refresh({ fallbackToSourceIfUnchanged: true });
  }

  private selectBaseRef(baseRef: string) {
    if (!baseRef || baseRef === this.baseRef) return;
    this.baseRef = baseRef;
    if (this.diffScope === 'branch') void this.refresh({ fallbackToSourceIfUnchanged: true });
  }

  private toggleCollapsedChangeDir(dirPath: string) {
    const next = new Set(this.collapsedChangeDirs ?? []);
    if (next.has(dirPath)) next.delete(dirPath);
    else next.add(dirPath);
    this.collapsedChangeDirs = next;
    writeCollapsedChangeDirs(this.scopeKey(), next);
  }

  private toggleCollapseAllChangeDirs(folderPaths: readonly string[], allCollapsed: boolean) {
    const next = allCollapsed ? new Set<string>() : new Set(folderPaths);
    this.collapsedChangeDirs = next;
    writeCollapsedChangeDirs(this.scopeKey(), next);
  }

  private async selectOpenTab(tab: OpenWorkspaceTab) {
    if (tab.external) {
      await this.openExternalPath(tab.path, 0);
      return;
    }
    const desiredDisplay =
      tab.display === 'diff' &&
      this.changes &&
      !this.changes.truncated &&
      !this.changes.files.some((entry) => entry.path === tab.path)
        ? 'source'
        : tab.display;
    await this.openFile(tab.path, desiredDisplay);
    if (this.tab === 'files') {
      await ensureWorkspaceAncestorsLoaded(
        this.ioContext(),
        tab.path,
        (this.expandedDirs ??= new Set()),
      );
    }
  }

  private closeOpenTab(pathToClose: string) {
    const active = this.externalPath || this.selected;
    const { tabs, nextActive } = closeOpenWorkspaceTab(this.openTabs ?? [], pathToClose, active);
    this.openTabs = tabs;
    if (active !== pathToClose) return;
    if (nextActive) {
      void this.selectOpenTab(nextActive);
      return;
    }
    this.revision++;
    this.selected = '';
    this.externalPath = '';
    this.source = undefined;
    this.diff = undefined;
    this.loading = false;
  }

  private async revealBreadcrumbDir(dirPath: string) {
    if (!dirPath) return;
    const needsRootReset = this.directory !== '.' && !dirPath.startsWith(`${this.directory}/`);
    const wasFiles = this.tab === 'files';
    this.tab = 'files';
    if (needsRootReset) {
      this.directory = '.';
      this.treeEntries = [];
    }
    if (!wasFiles || needsRootReset || !this.treeEntries.length) await this.refresh();
    await ensureWorkspaceAncestorsLoaded(
      this.ioContext(),
      dirPath,
      (this.expandedDirs ??= new Set()),
      true,
    );
  }

  private resolveEditorUrl(): string | null {
    return resolveWorkspaceEditorUrl({
      editor: this.editor,
      cwd: this.sessionCwd,
      host: this.sessionHost,
      externalPath: this.externalPath,
      selected: this.selected,
      source: this.source,
      line: this.line,
    });
  }

  private editorTargetMeta() {
    return computeEditorTargetMeta({
      sessionHost: this.sessionHost,
      sessionCwd: this.sessionCwd,
      externalPath: this.externalPath,
      selected: this.selected,
      source: this.source,
      line: this.line,
      editor: this.editor,
      canOpenEditor: Boolean(this.resolveEditorUrl()),
    });
  }

  private openInEditor() {
    const url = this.resolveEditorUrl();
    if (url) openEditorUrl(url);
  }

  private async copyCwd() {
    const cwd = this.sessionCwd?.trim();
    if (!cwd) return;
    try {
      await copyTextToClipboard(cwd);
      this.copiedCwd = true;
      if (this.copiedCwdTimer !== undefined) clearTimeout(this.copiedCwdTimer);
      this.copiedCwdTimer = setTimeout(() => {
        this.copiedCwd = false;
        this.copiedCwdTimer = undefined;
      }, 1600);
    } catch (error) {
      this.error = (error as Error).message;
    }
  }

  private async copyPath(path = this.externalPath || this.selected) {
    if (!path) return;
    try {
      await copyTextToClipboard(path);
      this.copiedPath = true;
      if (this.copiedTimer !== undefined) clearTimeout(this.copiedTimer);
      this.copiedTimer = setTimeout(() => {
        this.copiedPath = false;
        this.copiedTimer = undefined;
      }, 1600);
    } catch (error) {
      this.error = (error as Error).message;
    }
  }

  private startResize(event: MouseEvent) {
    this.resizeSession?.cancel();
    this.resizing = true;
    this.resizeSession = startSplitResize(
      event,
      this.navWidth ?? 240,
      (width) => (this.navWidth = width),
      (finalWidth) => {
        this.navWidth = finalWidth;
        this.resizing = false;
        this.resizeSession = undefined;
      },
    );
  }

  private handleResizeKeyDown(event: KeyboardEvent) {
    const next = nextNavWidthForKey(event, this.navWidth ?? 240);
    if (next === null) return;
    event.preventDefault();
    this.navWidth = next;
    writeNativeWorkspaceNavWidth(next);
  }

  render() {
    return renderWorkspaceHost(this, {
      cache: this.cache,
      mediaState: this.getMediaState(),
      mediaTarget: this.mediaTarget(),
      canOpenEditor: Boolean(this.resolveEditorUrl()),
      switchTab: (tab) => this.switchTab(tab),
      refresh: (options) => this.refresh(options),
      copyCwd: () => this.copyCwd(),
      copyPath: (path) => this.copyPath(path),
      openInEditor: () => this.openInEditor(),
      selectDiffScope: (scope) => this.selectDiffScope(scope),
      selectBaseRef: (ref) => this.selectBaseRef(ref),
      toggleCollapseAllChangeDirs: (dirs, all) => this.toggleCollapseAllChangeDirs(dirs, all),
      toggleCollapsedChangeDir: (dirPath) => this.toggleCollapsedChangeDir(dirPath),
      goToParentDir: () => {
        this.directory = this.directory.split('/').slice(0, -1).join('/') || '.';
        this.treeEntries = [];
        this.expandedDirs?.clear();
        void this.refresh();
      },
      openFile: (path, display) => this.openFile(path, display),
      expandDir: (path) => {
        (this.expandedDirs ??= new Set()).add(path);
        void expandWorkspaceDirectory(this.ioContext(), path);
      },
      collapseDir: (path) => this.expandedDirs?.delete(path),
      schedulePrefetch: (path, display) => this.schedulePrefetch(path, display),
      cancelPrefetch: (path, display) => this.cancelPrefetch(path, display),
      selectOpenTab: (tab) => this.selectOpenTab(tab),
      closeOpenTab: (path) => this.closeOpenTab(path),
      revealBreadcrumbDir: (dirPath) => this.revealBreadcrumbDir(dirPath),
      startResize: (event) => this.startResize(event),
      handleResizeKeyDown: (event) => this.handleResizeKeyDown(event),
    });
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-workspace': NativeWorkspace;
  }
}
