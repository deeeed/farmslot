import { html, LitElement } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { keyed } from 'lit/directives/keyed.js';

import type {
  NativeWorkerControlTarget,
  NativeWorkspaceChangesResult,
  NativeWorkspaceDiffResult,
  NativeWorkspaceDiffScope,
  NativeWorkspaceListResult,
  NativeWorkspaceReadResult,
} from '@farmslot/protocol';

import '../diff-viewer/pierre-views.js';
import '../shared/sleek-select.js';
import '../workspace/file-tree.js';
import '../workspace/tab-bar.js';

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
import { isTabularPath } from '../shared/workspace-file-preview.js';
import type { FileEntry } from '../workspace/file-tree.js';
import {
  closeRecentWorkspaceTab,
  type RecentWorkspaceTab,
  recordRecentWorkspaceTab,
} from '../workspace/tab-bar.js';
import { WorkspaceReads } from '../workspace/workspace-reads.js';

import {
  diffEntryCacheKey,
  isCacheEntryFresh,
  NativeWorkspaceCache,
  nativeWorkspaceScopeKey,
} from './native-workspace/workspace-cache.js';
import type {
  ChangeStatusFilter,
  ChangesViewMode,
} from './native-workspace/workspace-changes-nav.js';
import { loadCsvPreviewRenderer } from './native-workspace/workspace-csv-loader.js';
import { WorkspaceDropState } from './native-workspace/workspace-drop-state.js';
import {
  computeEditorTargetMeta,
  createWorkspaceBindings,
  HoverPrefetchScheduler,
  nextNavWidthForKey,
  resolveWorkspaceEditorUrl,
  type SplitResizeSession,
  startSplitResize,
  type WorkspaceTab,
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
  revealWorkspaceBreadcrumbDir,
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
import type {
  WorkspaceCsvView,
  WorkspaceDiffLayout,
} from './native-workspace/workspace-renderers.js';
import { nativeWorkspaceStyles } from './native-workspace/workspace-styles.js';
import { nativeWorkspaceUxStyles } from './native-workspace/workspace-styles-ux.js';
import { isMarkdownPath } from './native-workspace/workspace-tree.js';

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
  /** Hosted beside Chat: show Expand / Restore (the session view owns the layout). */
  @property({ type: Boolean }) expandable = false;
  @property({ type: Boolean }) expanded = false;
  /** Selected diff lines take a note, sent as a `diff-line-comment` event. */
  @property({ type: Boolean }) allowComments = false;
  @property({ attribute: false }) api: NativeSessionApi = gateway;
  @property({ attribute: false }) worker?: NativeWorkerControlTarget;
  @state() tab: WorkspaceTab = 'changes';
  @state() directory = '.';
  @state() listing?: NativeWorkspaceListResult;
  @state() treeEntries: FileEntry[] = [];
  @state() changes?: NativeWorkspaceChangesResult;
  @state() diffScope: NativeWorkspaceDiffScope = 'working-tree';
  @state() baseRef = '';
  @state() changesViewMode: ChangesViewMode = 'tree';
  @state() statusFilter: ChangeStatusFilter = 'all';
  @state() collapsedChangeDirs = new Set<string>();
  @state() openTabs: RecentWorkspaceTab[] = [];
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
  readonly drop = new WorkspaceDropState(this);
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
      getDiffScope: () => this.diffScope,
      setDiffScope: (v) => (this.diffScope = v),
      getBaseRef: () => this.baseRef,
      setBaseRef: (v) => (this.baseRef = v),
      getChangesView: () => this.changesViewMode,
      setChangesView: (v) => (this.changesViewMode = v),
      getCollapsedChangeDirs: () => [...(this.collapsedChangeDirs ?? [])],
      setCollapsedChangeDirs: (v) => (this.collapsedChangeDirs = new Set(v)),
      getDiffLayout: () => this.diffLayout,
      setDiffLayout: (v) => (this.diffLayout = v),
      getStatusFilter: () => this.statusFilter,
      setStatusFilter: (v) => (this.statusFilter = v),
    }).concat(this.drop.binding),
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
      target: this.sessionTarget(),
      scopeKey: this.scopeKey(),
      nextRevision: () => ++this.revision,
      isCurrentRevision: (rev) => rev === this.revision,
      currentScope: () => this.scopeKey(),
      onFileOpened: (path, display, external) => {
        this.openTabs = recordRecentWorkspaceTab(this.openTabs ?? [], { path, display, external });
      },
    };
  }

  private getMediaState(): WorkspaceMediaState {
    return (this.mediaState ??= new WorkspaceMediaState(this));
  }

  private sessionTarget() {
    const { sessionId, executionNodeId, worker } = this;
    return { sessionId, executionNodeId, worker };
  }

  private mediaTarget() {
    return { ...this.sessionTarget(), scopeKey: this.scopeKey() };
  }

  protected override willUpdate() {
    this.getMediaState().sync(this.mediaTarget(), this.source);
    if (
      this.source &&
      !this.source.directory &&
      this.display === 'source' &&
      (this.csvView ?? 'table') === 'table' &&
      !(this.line > 0) &&
      isTabularPath(this.source.path)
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
      this.collapsedChangeDirs = new Set();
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
      await openExternalWorkspacePath(this.ioContext(), selected, line);
    }
  }

  async openPath(path: string, line = 0) {
    this.drop.clear();
    // The Terminal tab has no file viewer.
    if (this.tab === 'terminal') this.tab = 'changes';
    return openWorkspacePath(this.ioContext(), path, line);
  }

  async openExternalPath(path: string, line = 0) {
    this.drop.clear();
    if (this.tab === 'terminal') this.tab = 'changes';
    return openExternalWorkspacePath(this.ioContext(), path, line);
  }

  openDrop(key: string, opensDrawer = false) {
    return this.drop.open(key, opensDrawer);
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
    const target = this.sessionTarget();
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

  private switchTab(tab: WorkspaceTab): Promise<void> {
    const from = this.tab;
    this.tab = tab;
    if (from === tab || tab === 'terminal') return Promise.resolve();
    this.reads.clear();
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
    return this.refresh({ fallbackToSourceIfUnchanged: true });
  }

  private selectDiffScope(scope: NativeWorkspaceDiffScope): Promise<void> {
    if (this.diffScope === scope) return Promise.resolve();
    this.diffScope = scope;
    return this.refresh({ fallbackToSourceIfUnchanged: true });
  }

  private selectBaseRef(baseRef: string): Promise<void> {
    if (!baseRef || baseRef === this.baseRef) return Promise.resolve();
    this.baseRef = baseRef;
    return this.diffScope === 'branch'
      ? this.refresh({ fallbackToSourceIfUnchanged: true })
      : Promise.resolve();
  }

  private toggleCollapsedChangeDir(dirPath: string) {
    const next = new Set(this.collapsedChangeDirs ?? []);
    if (next.has(dirPath)) next.delete(dirPath);
    else next.add(dirPath);
    this.collapsedChangeDirs = next;
  }

  private toggleCollapseAllChangeDirs(folderPaths: readonly string[], allCollapsed: boolean) {
    this.collapsedChangeDirs = allCollapsed ? new Set<string>() : new Set(folderPaths);
  }

  private async selectOpenTab(tab: RecentWorkspaceTab) {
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
    const { tabs, nextActive } = closeRecentWorkspaceTab(this.openTabs ?? [], pathToClose, active);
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
    await revealWorkspaceBreadcrumbDir(
      this.ioContext(),
      dirPath,
      (this.expandedDirs ??= new Set()),
      () => this.refresh(),
    );
    await this.updateComplete;
    const tree = this.renderRoot?.querySelector('file-tree');
    if (tree) {
      tree.selectedPath = `${dirPath.replace(/\/+$/, '')}/`;
      await tree.updateComplete;
      tree.selectedPath = this.selected;
    }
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

  private async copyWithFlag(value: string, field: 'copiedPath' | 'copiedCwd') {
    if (!value) return;
    try {
      await copyTextToClipboard(value);
      this[field] = true;
      const timerKey = field === 'copiedPath' ? 'copiedTimer' : 'copiedCwdTimer';
      if (this[timerKey] !== undefined) clearTimeout(this[timerKey]);
      this[timerKey] = setTimeout(() => {
        this[field] = false;
        this[timerKey] = undefined;
      }, 1600);
    } catch (error) {
      this.error = (error as Error).message;
    }
  }

  private copyCwd() {
    return this.copyWithFlag(this.sessionCwd?.trim() ?? '', 'copiedCwd');
  }

  private copyPath(path = this.externalPath || this.selected) {
    return this.copyWithFlag(path, 'copiedPath');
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

  private renderDiff(diff: NativeWorkspaceDiffResult) {
    const review = () =>
      // A note being written stays with its session.
      keyed(
        this.sessionId,
        html`<pierre-diff-view
          .filename=${diff.path}
          .diff=${diff.diff}
          .diffStyle=${this.diffLayout ?? 'unified'}
          .allowComments=${this.allowComments}
        ></pierre-diff-view>`,
      );
    return this.tab === 'files' || this.testFilter.hides(diff.path)
      ? this.testFilter.renderFileDiff(diff.path, review)
      : review();
  }

  render() {
    const workspace = renderWorkspaceHost(this, {
      cache: this.cache,
      mediaState: this.getMediaState(),
      mediaTarget: this.mediaTarget(),
      canOpenEditor: Boolean(this.resolveEditorUrl()),
      switchTab: (tab) => void this.switchTab(tab),
      refresh: (options) => this.refresh(options),
      copyCwd: () => this.copyCwd(),
      copyPath: (path) => this.copyPath(path),
      openInEditor: () => this.openInEditor(),
      selectDiffScope: (scope) => void this.selectDiffScope(scope),
      selectBaseRef: (ref) => void this.selectBaseRef(ref),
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
      renderDiff: (diff) => this.renderDiff(diff),
    });
    return this.drop.renderOver(workspace);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-workspace': NativeWorkspace;
  }
}
