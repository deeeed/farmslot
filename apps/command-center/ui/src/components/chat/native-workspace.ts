import { html, LitElement, nothing } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import type {
  NativeWorkerControlTarget,
  NativeWorkspaceChangesResult,
  NativeWorkspaceDiffResult,
  NativeWorkspaceListResult,
  NativeWorkspaceReadResult,
} from '@farmslot/protocol';

import '../diff-viewer/pierre-views.js';
import '../workspace/file-tree.js';

import { gateway } from '../../gateway-client.js';
import { copyTextToClipboard } from '../../utils/clipboard.js';
import { onHighlighterReady } from '../../utils/code-highlight.js';
import { diffSelectionHandOff } from '../../utils/diff-test-filter.js';
import {
  buildEditorUrl,
  type EditorId,
  getEditorOption,
  isLocalEditorHost,
  openEditorUrl,
  readPreferredEditor,
  writePreferredEditor,
} from '../../utils/editor-links.js';
import {
  readNativeWorkspaceNavWidth,
  writeNativeWorkspaceNavWidth,
} from '../../utils/ui-preferences-storage.js';
import { ViewStateBindings } from '../../utils/view-state.js';
import { DiffTestFilterController } from '../shared/diff-test-filter-controller.js';
import type { FileEntry } from '../workspace/file-tree.js';
import { WorkspaceReads } from '../workspace/workspace-reads.js';

import {
  isCacheEntryFresh,
  NativeWorkspaceCache,
  nativeWorkspaceScopeKey,
} from './native-workspace/workspace-cache.js';
import {
  createWorkspaceBindings,
  HoverPrefetchScheduler,
  nextNavWidthForKey,
  type SplitResizeSession,
  startSplitResize,
} from './native-workspace/workspace-effects.js';
import {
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
  isBinaryMediaPath,
  nativeWorkspaceMediaStyles,
  renderNativeWorkspaceSource,
  resolveSourceMediaKind,
  type WorkspaceHtmlView,
  type WorkspaceMediaBg,
  type WorkspaceMediaZoom,
  type WorkspaceSvgView,
} from './native-workspace/workspace-media.js';
import { WorkspaceMediaState } from './native-workspace/workspace-media-controller.js';
import {
  renderChangesNav,
  renderFilesNav,
  renderPreviewToolbar,
  renderWorkspaceBody,
  renderWorkspaceHeader,
} from './native-workspace/workspace-renderers.js';
import { nativeWorkspaceStyles } from './native-workspace/workspace-styles.js';
import {
  buildGitStatusMap,
  filterChangedFiles,
  filterFileTree,
  isMarkdownPath,
  parseDiffStats,
} from './native-workspace/workspace-tree.js';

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
  @state() selected = '';
  @state() externalPath = '';
  @state() source?: NativeWorkspaceReadResult;
  @state() diff?: NativeWorkspaceDiffResult;
  @state() display: 'source' | 'diff' = 'diff';
  @state() line = 0;
  @state() markdownView: 'rendered' | 'raw' = 'rendered';
  @state() svgView: WorkspaceSvgView = 'preview';
  @state() htmlView: WorkspaceHtmlView = 'preview';
  @state() private mediaBg: WorkspaceMediaBg = 'checker';
  @state() private mediaZoom: WorkspaceMediaZoom = 'fit';
  @state() error = '';
  @state() loading = false;
  @state() private filterQuery = '';
  @state() private sidebarCollapsed = false;
  @state() private navWidth = readNativeWorkspaceNavWidth();
  @state() private resizing = false;
  @state() private editor: EditorId = readPreferredEditor() ?? 'cursor';
  @state() private copiedPath = false;
  @state() private copiedCwd = false;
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

  static styles = [nativeWorkspaceStyles, nativeWorkspaceMediaStyles];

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

  private async refresh(options: { background?: boolean; force?: boolean } = {}) {
    const io = this.ioContext();
    const selected = this.selected || this.externalPath;
    const external = !options.background && (selected.startsWith('/') || selected.startsWith('~/'));
    const line = this.line;
    if (external) {
      this.externalPath = selected;
      this.selected = '';
    }
    const refreshing = refreshWorkspaceTab(io, {
      ...options,
      expandedDirs: this.expandedDirs ? [...this.expandedDirs] : [],
    });
    const revision = this.revision;
    await refreshing;
    if (external && io.currentScope() === io.scopeKey && io.isCurrentRevision(revision)) {
      await this.openExternalPath(selected, line);
    }
  }

  /** Opens `path` (relative to the workspace) in the Files tab at `line`, listing its directory. */
  async openPath(path: string, line = 0) {
    return openWorkspacePath(this.ioContext(), path, line);
  }

  /** Opens an external file (registered slot or admin bypass) read-only in the preview pane. */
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
    if (isCacheEntryFresh(display === 'source' ? cache.reads.peek(path) : cache.diffs.peek(path)))
      return;
    const scopeKey = this.scopeKey();
    const target = {
      sessionId: this.sessionId,
      executionNodeId: this.executionNodeId,
      worker: this.worker,
    };
    (this.prefetchScheduler ??= new HoverPrefetchScheduler()).schedule(`${display}:${path}`, () => {
      void prefetchWorkspaceEntry({
        reads: this.prefetchReads ?? this.reads,
        cache,
        target,
        path,
        display,
        scopeKey,
        currentScope: () => this.scopeKey(),
      });
    });
  }

  private changeSplit() {
    return this.testFilter.split(
      (this.changes?.files ?? []).map((file) => ({ ...file, additions: 0, deletions: 0 })),
    );
  }

  private leaveHiddenFile() {
    if (this.tab !== 'changes' || !this.selected || !this.testFilter.hides(this.selected)) return;
    const handOff = diffSelectionHandOff(
      this.changeSplit().visible,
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
    this.selected = '';
    this.externalPath = '';
    this.source = undefined;
    this.diff = undefined;
    void this.refresh();
  }

  private openInEditor() {
    const activeExternal = this.externalPath?.trim() || '';
    const confinedPath = activeExternal && !this.source?.externalSource && this.source?.path;
    const absolutePath =
      !confinedPath && activeExternal.startsWith('/') ? activeExternal : undefined;
    if (activeExternal && !confinedPath && !absolutePath) return;
    const url = buildEditorUrl({
      editor: this.editor ?? 'cursor',
      cwd: this.sessionCwd ?? '',
      absolutePath,
      relativePath: confinedPath || this.selected || undefined,
      line: this.line > 0 ? this.line : undefined,
      host: this.sessionHost || undefined,
    });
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

  private renderDiff(diff: NativeWorkspaceDiffResult) {
    const review = () =>
      html`<pierre-diff-view .filename=${diff.path} .diff=${diff.diff}></pierre-diff-view>`;
    return this.tab === 'files' || this.testFilter.hides(diff.path)
      ? this.testFilter.renderFileDiff(diff.path, review)
      : review();
  }

  private renderSource(source: NativeWorkspaceReadResult) {
    const media = this.getMediaState();
    const target = this.mediaTarget();
    return renderNativeWorkspaceSource({
      source,
      line: this.line,
      markdownView: this.markdownView,
      svgView: this.svgView ?? 'preview',
      htmlView: this.htmlView ?? 'preview',
      bg: this.mediaBg ?? 'checker',
      zoom: this.mediaZoom ?? 'fit',
      rate: media.rate,
      duration: media.duration,
      dimensions: media.dimensions,
      loadError: media.loadError || undefined,
      resolveSrc: () => media.resolveSrc(target, source),
      onOpenEntry: (path) =>
        void (/^~?\//.test(path) ? this.openExternalPath(path) : this.openPath(path)),
      onSelectBg: (bg) => (this.mediaBg = bg),
      onSelectZoom: (zoom) => (this.mediaZoom = zoom),
      onSelectHtmlView: (mode) => (this.htmlView = mode),
      onDimensions: (width, height) => {
        media.dimensions = { width, height };
        media.markLoaded();
        this.requestUpdate();
      },
      onSelectRate: (rate, el) => {
        media.rate = rate;
        if (el) el.playbackRate = rate;
        this.requestUpdate();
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
        this.requestUpdate();
      },
      onLoadError: (message) => media.handleLoadError(target, source, message),
    });
  }

  private renderNav(filter: string, changeSplit: ReturnType<NativeWorkspace['changeSplit']>) {
    if (this.tab === 'files') {
      return renderFilesNav({
        directory: this.directory,
        entries: filterFileTree(this.treeEntries ?? [], filter),
        gitStatus: buildGitStatusMap(this.changes),
        selected: this.selected,
        disableUrlSync: true,
        expandAll: Boolean(filter.trim()),
        truncated: this.listing?.truncated,
        onParentDir: () => {
          this.directory = this.directory.split('/').slice(0, -1).join('/') || '.';
          this.treeEntries = [];
          this.expandedDirs?.clear();
          this.selected = '';
          this.externalPath = '';
          this.source = undefined;
          this.diff = undefined;
          void this.refresh();
        },
        onSelectFile: (path) => void this.openFile(path, 'source'),
        onExpandDir: (path) => {
          (this.expandedDirs ??= new Set()).add(path);
          void expandWorkspaceDirectory(this.ioContext(), path);
        },
        onCollapseDir: (path) => this.expandedDirs?.delete(path),
        onHoverStart: (path) => this.schedulePrefetch(path, 'source'),
        onHoverEnd: (path) => this.prefetchScheduler?.cancel(`source:${path}`),
        onCopyPath: (path) => void this.copyPath(path),
      });
    }
    return renderChangesNav({
      hasChangesResult: Boolean(this.changes),
      rows: filterChangedFiles(changeSplit.visible, filter),
      totalCount: this.changes?.files.length ?? 0,
      hiddenCount: changeSplit.hiddenCount,
      repository: this.changes?.repository,
      truncated: this.changes?.truncated,
      selected: this.selected,
      filterQuery: filter,
      diffStatFor: (path) => {
        const cached = this.cache?.diffs.peek(path)?.value.diff;
        return cached ? parseDiffStats(cached) : undefined;
      },
      onSelect: (path) => void this.openFile(path, isBinaryMediaPath(path) ? 'source' : 'diff'),
      onHoverStart: (path) =>
        this.schedulePrefetch(path, isBinaryMediaPath(path) ? 'source' : 'diff'),
      onHoverEnd: (path) =>
        this.prefetchScheduler?.cancel(`${isBinaryMediaPath(path) ? 'source' : 'diff'}:${path}`),
    });
  }

  private previewContent() {
    if (this.source) return this.renderSource(this.source);
    if (this.diff) {
      return this.diff.diff
        ? this.renderDiff(this.diff)
        : html`<p class="empty">No changes against HEAD for this file.</p>`;
    }
    return html`<p class="empty">
      ${this.loading ? 'Loading workspace…' : 'Select a file to inspect.'}
    </p>`;
  }

  private editorTargetMeta() {
    const isRemoteHost = !isLocalEditorHost(this.sessionHost);
    const activeExternal = this.externalPath?.trim() || '';
    const activePath = activeExternal || this.selected;
    const isExternal = Boolean(activeExternal || this.source?.externalSource);
    const activeEditor = getEditorOption(this.editor ?? 'cursor');
    const target = activePath
      ? `${activePath}${this.line > 0 ? `:${this.line}` : ''}`
      : this.sessionCwd || 'workspace';
    return {
      isRemoteHost,
      activePath,
      isExternal,
      canOpenEditor: Boolean(activeExternal || this.sessionCwd),
      editorLabel: activeEditor.label,
      editorTargetTitle: isRemoteHost
        ? `Open ${target} via SSH remote (${this.sessionHost})`
        : `Open ${target} in editor`,
    };
  }

  render() {
    const changeSplit = this.changeSplit();
    const filter = this.filterQuery ?? '';
    const meta = this.editorTargetMeta();
    const errorText = this.error || this.reads.error;
    const statusText =
      this.reads.status && !this.reads.error && this.reads.status !== errorText
        ? this.reads.status
        : '';
    return html`
      ${renderWorkspaceHeader({
        tab: this.tab,
        changeCount: this.changes?.files.length ?? 0,
        hasReadError: Boolean(this.reads.error),
        canOpenEditor: meta.canOpenEditor,
        isRemoteHost: meta.isRemoteHost,
        editor: this.editor ?? 'cursor',
        editorTargetTitle: meta.editorTargetTitle,
        sessionCwd: this.sessionCwd,
        copiedCwd: Boolean(this.copiedCwd),
        onCopyCwd: () => void this.copyCwd(),
        testFilterControls:
          this.tab === 'changes' ? this.testFilter.renderControls(changeSplit.summary) : nothing,
        onSwitchTab: (tab) => this.switchTab(tab),
        onRetry: () => void this.reads.retry(),
        onRefresh: () => void this.refresh({ force: true }),
        onOpenEditor: () => this.openInEditor(),
        onSelectEditor: (id) => {
          this.editor = id;
          writePreferredEditor(id);
        },
      })}
      ${statusText ? html`<p class="ws-scope" role="status">${statusText}</p>` : nothing}
      ${errorText ? html`<div class="error" role="alert">${errorText}</div>` : nothing}
      ${renderWorkspaceBody({
        tab: this.tab,
        sidebarCollapsed: Boolean(this.sidebarCollapsed),
        navWidth: this.navWidth ?? 240,
        resizing: Boolean(this.resizing),
        filterQuery: filter,
        navContent: this.renderNav(filter, changeSplit),
        previewToolbar: renderPreviewToolbar({
          selected: meta.activePath,
          display: this.display,
          line: this.line,
          markdownView: this.markdownView,
          svgView: this.svgView ?? 'preview',
          sidebarCollapsed: Boolean(this.sidebarCollapsed),
          copiedPath: Boolean(this.copiedPath),
          isExternal: meta.isExternal,
          externalSource: this.source?.externalSource,
          editorLabel: meta.editorLabel,
          canOpenEditor: meta.canOpenEditor,
          editorTargetTitle: meta.editorTargetTitle,
          sourceContent: this.source?.content,
          sourceMediaKind: resolveSourceMediaKind(this.source),
          sourceMimeType: this.source?.mimeType,
          sourceSizeBytes: this.source?.sizeBytes,
          diffStat: this.diff?.diff ? parseDiffStats(this.diff.diff) : undefined,
          onToggleSidebar: () => (this.sidebarCollapsed = !this.sidebarCollapsed),
          onCopyPath: () => void this.copyPath(),
          onOpenEditor: () => this.openInEditor(),
          onSelectDisplay: (display) => void this.openFile(this.selected, display),
          onSelectMarkdownView: (mode) => (this.markdownView = mode),
          onSelectSvgView: (mode) => (this.svgView = mode),
        }),
        previewContent: this.previewContent(),
        onFilterInput: (value) => (this.filterQuery = value),
        onFilterClear: () => (this.filterQuery = ''),
        onResizeStart: (e) => this.startResize(e),
        onResizeKeyDown: (e) => this.handleResizeKeyDown(e),
      })}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-workspace': NativeWorkspace;
  }
}
