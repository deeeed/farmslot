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
  isLocalEditorHost,
  openEditorUrl,
  readPreferredEditor,
  writePreferredEditor,
} from '../../utils/editor-links.js';
import { renderChatMarkdown } from '../../utils/markdown.js';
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
  openWorkspacePath,
  prefetchWorkspaceEntry,
  refreshWorkspaceTab,
  resetWorkspaceHostData,
  type WorkspaceIoContext,
  type WorkspaceReadHandle,
} from './native-workspace/workspace-io.js';
import {
  buildNativeWorkspaceMediaUrl,
  isBinaryMediaPath,
  nativeWorkspaceMediaStyles,
  renderAudioVideoPreview,
  renderImageMediaPreview,
  resolveNativeWorkspacePlaybackUrl,
  resolveSourceMediaKind,
  utf8ToBase64,
  type WorkspaceMediaBg,
  type WorkspaceMediaZoom,
  type WorkspaceSvgView,
} from './native-workspace/workspace-media.js';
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
  @state() source?: NativeWorkspaceReadResult;
  @state() diff?: NativeWorkspaceDiffResult;
  @state() display: 'source' | 'diff' = 'diff';
  @state() line = 0;
  @state() markdownView: 'rendered' | 'raw' = 'rendered';
  @state() svgView: WorkspaceSvgView = 'preview';
  @state() private mediaBg: WorkspaceMediaBg = 'checker';
  @state() private mediaZoom: WorkspaceMediaZoom = 'fit';
  @state() private mediaRate = 1;
  @state() private mediaDimensions?: { width: number; height: number };
  @state() private mediaDuration?: number;
  @state() private mediaUrl = '';
  @state() private mediaLoadError = '';
  @state() error = '';
  @state() loading = false;
  @state() private filterQuery = '';
  @state() private sidebarCollapsed = false;
  @state() private navWidth = readNativeWorkspaceNavWidth();
  @state() private resizing = false;
  @state() private editor: EditorId = readPreferredEditor() ?? 'cursor';
  @state() private copiedPath = false;
  private revision = 0;
  private mediaUrlKey = '';
  private mediaAbort?: AbortController;
  private cache?: NativeWorkspaceCache;
  private prefetchScheduler?: HoverPrefetchScheduler;
  private resizeSession?: SplitResizeSession;
  private liveRefreshTimer?: ReturnType<typeof setTimeout>;
  private copiedTimer?: ReturnType<typeof setTimeout>;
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
      getFile: () => this.selected,
      setFile: (v) => (this.selected = v),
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
      this.displayChoices.restore();
      this.revision++;
      resetWorkspaceHostData(this, this.cache);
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
    this.mediaAbort?.abort();
    this.mediaAbort = undefined;
    this.stopHighlightListener?.();
    this.stopHighlightListener = undefined;
  }

  private refresh(options: { background?: boolean; force?: boolean } = {}) {
    return refreshWorkspaceTab(this.ioContext(), {
      ...options,
      expandedDirs: this.expandedDirs ? [...this.expandedDirs] : [],
    });
  }

  /** Opens `path` (relative to the workspace) in the Files tab at `line`, listing its directory. */
  async openPath(path: string, line = 0) {
    return openWorkspacePath(this.ioContext(), path, line);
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
    this.source = undefined;
    this.diff = undefined;
    void this.refresh();
  }

  private openInEditor() {
    const url = buildEditorUrl({
      editor: this.editor ?? 'cursor',
      cwd: this.sessionCwd ?? '',
      relativePath: this.selected || undefined,
      line: this.line > 0 ? this.line : undefined,
      host: this.sessionHost || undefined,
    });
    if (url) openEditorUrl(url);
  }

  private async copyPath(path = this.selected) {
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

  private syncMediaSource(source: NativeWorkspaceReadResult): string {
    const kind = resolveSourceMediaKind(source);
    if (!kind) return '';
    const nextKey = `${this.scopeKey()}\u001f${source.path}\u001f${source.sizeBytes ?? ''}\u001f${source.encoding ?? ''}`;
    const sourceChanged = this.mediaUrlKey !== nextKey;
    if (sourceChanged) {
      this.mediaAbort?.abort();
      this.mediaAbort = undefined;
      this.mediaUrlKey = nextKey;
      this.mediaDimensions = undefined;
      this.mediaDuration = undefined;
      this.mediaLoadError = '';
      this.mediaRate = 1;
      this.mediaUrl = '';
    }
    if (kind === 'svg') return `data:image/svg+xml;base64,${utf8ToBase64(source.content)}`;
    if (kind === 'image' && source.encoding === 'base64' && source.content) {
      return `data:${source.mimeType || 'image/png'};base64,${source.content}`;
    }
    const baseUrl = buildNativeWorkspaceMediaUrl({
      sessionId: this.sessionId,
      executionNodeId: this.executionNodeId,
      path: source.path,
      worker: this.worker,
    });
    if (sourceChanged) {
      const controller = new AbortController();
      this.mediaAbort = controller;
      void resolveNativeWorkspacePlaybackUrl(baseUrl, controller.signal)
        .then((resolved) => {
          if (!controller.signal.aborted && this.mediaUrlKey === nextKey) {
            this.mediaUrl = resolved;
          }
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted && this.mediaUrlKey === nextKey) {
            this.mediaLoadError = error instanceof Error ? error.message : String(error);
          }
        });
    }
    return this.mediaUrl || baseUrl;
  }

  private renderSource(source: NativeWorkspaceReadResult) {
    const mediaKind = resolveSourceMediaKind(source);
    if (
      mediaKind === 'image' ||
      (mediaKind === 'svg' && this.svgView !== 'source' && !(this.line > 0))
    ) {
      const src = this.syncMediaSource(source);
      return renderImageMediaPreview({
        source,
        kind: mediaKind,
        src,
        bg: this.mediaBg ?? 'checker',
        zoom: this.mediaZoom ?? 'fit',
        dimensions: this.mediaDimensions,
        loadError: this.mediaLoadError || undefined,
        onSelectBg: (bg) => (this.mediaBg = bg),
        onSelectZoom: (zoom) => (this.mediaZoom = zoom),
        onDimensions: (width, height) => (this.mediaDimensions = { width, height }),
        onLoadError: (message) => (this.mediaLoadError = message),
      });
    }
    if (mediaKind === 'audio' || mediaKind === 'video') {
      const src = this.syncMediaSource(source);
      return renderAudioVideoPreview({
        source,
        kind: mediaKind,
        src,
        rate: this.mediaRate ?? 1,
        duration: this.mediaDuration,
        dimensions: this.mediaDimensions,
        loadError: this.mediaLoadError || undefined,
        onSelectRate: (rate, el) => {
          this.mediaRate = rate;
          if (el) el.playbackRate = rate;
        },
        onLoadedMetadata: (el) => {
          if (Number.isFinite(el.duration) && el.duration > 0) this.mediaDuration = el.duration;
          if (mediaKind === 'video') {
            const video = el as HTMLVideoElement;
            if (video.videoWidth > 0 && video.videoHeight > 0) {
              this.mediaDimensions = { width: video.videoWidth, height: video.videoHeight };
            }
          }
        },
        onLoadError: (message) => (this.mediaLoadError = message),
      });
    }
    if (!isMarkdownPath(source.path) || this.line > 0) {
      return html`<pierre-file-view
        .path=${source.path}
        .content=${source.content}
        .line=${this.line}
      ></pierre-file-view>`;
    }
    return this.markdownView === 'rendered'
      ? html`<div
          class="markdown"
          data-testid="workspace-markdown"
          .innerHTML=${renderChatMarkdown(source.content)}
        ></div>`
      : html`<pierre-file-view .path=${source.path} .content=${source.content}></pierre-file-view>`;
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

  render() {
    const changeSplit = this.changeSplit();
    const filter = this.filterQuery ?? '';
    const isRemoteHost = !isLocalEditorHost(this.sessionHost);
    const editorTarget = this.selected
      ? `${this.selected}${this.line > 0 ? `:${this.line}` : ''}`
      : this.sessionCwd || 'workspace';
    const previewContent = this.source
      ? this.renderSource(this.source)
      : this.diff
        ? this.diff.diff
          ? this.renderDiff(this.diff)
          : html`<p class="empty">No changes against HEAD for this file.</p>`
        : html`<p class="empty">
            ${this.loading ? 'Loading workspace…' : 'Select a file to inspect.'}
          </p>`;
    const errorText = this.error || this.reads.error;
    const statusText =
      this.reads.status && !this.reads.error && this.reads.status !== errorText
        ? this.reads.status
        : '';
    const sourceMediaKind = resolveSourceMediaKind(this.source);
    return html`
      ${renderWorkspaceHeader({
        tab: this.tab,
        changeCount: this.changes?.files.length ?? 0,
        hasReadError: Boolean(this.reads.error),
        canOpenEditor: Boolean(this.sessionCwd),
        isRemoteHost,
        editor: this.editor ?? 'cursor',
        editorTargetTitle: isRemoteHost
          ? `Open ${editorTarget} via SSH remote (${this.sessionHost})`
          : `Open ${editorTarget} in editor`,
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
          selected: this.selected,
          display: this.display,
          line: this.line,
          markdownView: this.markdownView,
          svgView: this.svgView ?? 'preview',
          sidebarCollapsed: Boolean(this.sidebarCollapsed),
          copiedPath: Boolean(this.copiedPath),
          sourceContent: this.source?.content,
          sourceMediaKind,
          sourceMimeType: this.source?.mimeType,
          sourceSizeBytes: this.source?.sizeBytes,
          diffStat: this.diff?.diff ? parseDiffStats(this.diff.diff) : undefined,
          onToggleSidebar: () => (this.sidebarCollapsed = !this.sidebarCollapsed),
          onCopyPath: () => void this.copyPath(),
          onSelectDisplay: (display) => void this.openFile(this.selected, display),
          onSelectMarkdownView: (mode) => (this.markdownView = mode),
          onSelectSvgView: (mode) => (this.svgView = mode),
        }),
        previewContent,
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
