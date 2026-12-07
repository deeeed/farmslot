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
  openEditorUrl,
  readPreferredEditor,
  writePreferredEditor,
} from '../../utils/editor-links.js';
import { renderChatMarkdown } from '../../utils/markdown.js';
import { readNativeWorkspaceNavWidth } from '../../utils/ui-preferences-storage.js';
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
  renderChangesNav,
  renderFilesNav,
  renderPreviewToolbar,
  renderQuickFilterBar,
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
  @state() error = '';
  @state() loading = false;
  @state() private filterQuery = '';
  @state() private sidebarCollapsed = false;
  @state() private navWidth = readNativeWorkspaceNavWidth();
  @state() private resizing = false;
  @state() private editor: EditorId = readPreferredEditor() ?? 'cursor';
  @state() private copiedPath = false;
  private revision = 0;
  private cache?: NativeWorkspaceCache;
  private prefetchScheduler?: HoverPrefetchScheduler;
  private resizeSession?: SplitResizeSession;
  private liveRefreshTimer?: ReturnType<typeof setTimeout>;
  private copiedTimer?: ReturnType<typeof setTimeout>;
  private stopHighlightListener?: () => void;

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

  static styles = nativeWorkspaceStyles;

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
      this.reads.clear();
      this.prefetchReads?.clear();
      this.prefetchScheduler?.cancel();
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
    this.stopHighlightListener?.();
    this.stopHighlightListener = undefined;
  }

  private refresh(options: { background?: boolean; force?: boolean } = {}) {
    return refreshWorkspaceTab(this.ioContext(), options);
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

  private renderDiff(diff: NativeWorkspaceDiffResult) {
    const review = () =>
      html`<pierre-diff-view .filename=${diff.path} .diff=${diff.diff}></pierre-diff-view>`;
    return this.tab === 'files' || this.testFilter.hides(diff.path)
      ? this.testFilter.renderFileDiff(diff.path, review)
      : review();
  }

  private renderSource(source: NativeWorkspaceReadResult) {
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

  render() {
    const changeSplit = this.changeSplit();
    const filter = this.filterQuery ?? '';
    return html`
      ${renderWorkspaceHeader({
        tab: this.tab,
        changeCount: this.changes?.files.length ?? 0,
        hasReadError: Boolean(this.reads.error),
        canOpenEditor: Boolean(this.sessionCwd),
        editor: this.editor ?? 'cursor',
        editorTargetTitle: this.selected
          ? `Open ${this.selected}${this.line > 0 ? `:${this.line}` : ''} in editor`
          : `Open ${this.sessionCwd || 'workspace'} in editor`,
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
      ${this.reads.status
        ? html`<p class="ws-scope" role="status">${this.reads.status}</p>`
        : nothing}
      ${this.error ? html`<div class="error" role="alert">${this.error}</div>` : nothing}
      <div class="body">
        <nav
          class="tree-pane ${this.sidebarCollapsed ? 'collapsed' : ''}"
          style="width: ${this.navWidth ?? 240}px"
          aria-label=${this.tab === 'files' ? 'Workspace files' : 'Changed files'}
        >
          ${renderQuickFilterBar(
            filter,
            (value) => (this.filterQuery = value),
            () => (this.filterQuery = ''),
          )}
          <div class="nav-scroll">
            ${this.tab === 'files'
              ? renderFilesNav({
                  directory: this.directory,
                  entries: filterFileTree(this.treeEntries ?? [], filter),
                  gitStatus: buildGitStatusMap(this.changes),
                  selected: this.selected,
                  disableUrlSync: Boolean(this.disableUrlSync),
                  expandAll: Boolean(filter.trim()),
                  truncated: this.listing?.truncated,
                  onParentDir: () => {
                    this.directory = this.directory.split('/').slice(0, -1).join('/') || '.';
                    this.treeEntries = [];
                    this.selected = '';
                    this.source = undefined;
                    this.diff = undefined;
                    void this.refresh();
                  },
                  onSelectFile: (path) => void this.openFile(path, 'source'),
                  onExpandDir: (path) =>
                    void expandWorkspaceDirectory(this.ioContext(), path, this.revision),
                  onHoverStart: (path) => this.schedulePrefetch(path, 'source'),
                  onHoverEnd: (path) => this.prefetchScheduler?.cancel(`source:${path}`),
                  onCopyPath: (path) => void this.copyPath(path),
                })
              : renderChangesNav({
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
                  onSelect: (path) => void this.openFile(path, 'diff'),
                  onHoverStart: (path) => this.schedulePrefetch(path, 'diff'),
                  onHoverEnd: (path) => this.prefetchScheduler?.cancel(`diff:${path}`),
                })}
          </div>
        </nav>
        <div
          class="split-handle ${this.resizing ? 'active' : ''} ${this.sidebarCollapsed
            ? 'collapsed'
            : ''}"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize workspace sidebar"
          @mousedown=${(e: MouseEvent) => this.startResize(e)}
        ></div>
        <section class="viewer" aria-label="File preview">
          ${renderPreviewToolbar({
            selected: this.selected,
            display: this.display,
            line: this.line,
            markdownView: this.markdownView,
            sidebarCollapsed: Boolean(this.sidebarCollapsed),
            copiedPath: Boolean(this.copiedPath),
            sourceContent: this.source?.content,
            diffStat: this.diff?.diff ? parseDiffStats(this.diff.diff) : undefined,
            onToggleSidebar: () => (this.sidebarCollapsed = !this.sidebarCollapsed),
            onCopyPath: () => void this.copyPath(),
            onSelectDisplay: (display) => void this.openFile(this.selected, display),
            onSelectMarkdownView: (mode) => (this.markdownView = mode),
          })}
          ${this.source
            ? this.renderSource(this.source)
            : this.diff
              ? this.diff.diff
                ? this.renderDiff(this.diff)
                : html`<p class="empty">No changes against HEAD for this file.</p>`
              : html`<p class="empty">
                  ${this.loading ? 'Loading workspace…' : 'Select a file to inspect.'}
                </p>`}
        </section>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'native-workspace': NativeWorkspace;
  }
}
