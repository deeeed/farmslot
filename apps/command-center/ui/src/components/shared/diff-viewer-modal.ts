import { html, LitElement, nothing, type TemplateResult } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import '../diff-viewer/diff-review.js';

import { readStoredArtifact } from '../../artifact-response.js';
import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { formatDiffFileCount, visibleDiffSelection } from '../../utils/diff-test-filter.js';
import { type DiffFileEntry, parseUnifiedDiff } from '../../utils/unified-diff.js';
import {
  type DiffReviewNote,
  formatReviewNotesBatch,
  isEditableKeyboardEvent,
  isLowSignalDiffPath,
  nextUnviewedDiffPath,
  stepDiffIndex,
} from '../diff-viewer/diff-review-nav-model.js';

import { DiffTestFilterController } from './diff-test-filter-controller.js';

interface DiffTreeFolder {
  kind: 'folder';
  name: string;
  path: string;
  files: number;
  additions: number;
  deletions: number;
  children: DiffTreeNode[];
}

interface DiffTreeFile {
  kind: 'file';
  name: string;
  path: string;
  file: DiffFileEntry;
}

type DiffTreeNode = DiffTreeFolder | DiffTreeFile;

function groupSegments(pathValue: string): string[] {
  return pathValue.split('/').filter(Boolean);
}

function buildDiffTree(files: DiffFileEntry[]): DiffTreeFolder {
  const root: DiffTreeFolder = {
    kind: 'folder',
    name: '',
    path: '',
    files: 0,
    additions: 0,
    deletions: 0,
    children: [],
  };
  const folderByPath = new Map<string, DiffTreeFolder>([['', root]]);

  for (const file of files) {
    const segments = groupSegments(file.path);
    const fileName = segments.pop() ?? file.path;
    let current = root;
    current.files += 1;
    current.additions += file.additions;
    current.deletions += file.deletions;

    for (const segment of segments) {
      const folderPath = current.path ? `${current.path}/${segment}` : segment;
      let folder = folderByPath.get(folderPath);
      if (!folder) {
        folder = {
          kind: 'folder',
          name: segment,
          path: folderPath,
          files: 0,
          additions: 0,
          deletions: 0,
          children: [],
        };
        folderByPath.set(folderPath, folder);
        current.children.push(folder);
      }
      folder.files += 1;
      folder.additions += file.additions;
      folder.deletions += file.deletions;
      current = folder;
    }

    current.children.push({ kind: 'file', name: fileName, path: file.path, file });
  }

  const sortTree = (folder: DiffTreeFolder) => {
    folder.children.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const child of folder.children) {
      if (child.kind === 'folder') sortTree(child);
    }
  };
  sortTree(root);
  return root;
}

@customElement('diff-viewer-modal')
export class DiffViewerModal extends LitElement {
  protected override createRenderRoot() {
    return this;
  }

  @property({ type: Boolean }) open = false;
  @property() title = 'Diff';
  @property() diffText = '';
  @property() artifactUrl = '';
  /** Shown in place of the diff, such as for content that failed verification. */
  @property() notice = '';
  /**
   * Effective test-file globs from the host's `git.branchDiff` result, so the
   * modal agrees with the changed-files list on what counts as a test. Null
   * falls back to the built-in defaults.
   */
  @property({ attribute: false }) testPatterns: readonly string[] | null = null;

  @state() private _loadedText = '';
  @state() private _loading = false;
  @state() private _error = '';
  @state() private _selectedPath = '';
  @state() private _viewedPaths: Set<string> = new Set();
  @state() private _expandedLowSignalPaths: Set<string> = new Set();
  @state() private _reviewNotes: DiffReviewNote[] = [];
  @state() private _notesCopyState: 'idle' | 'copied' | 'failed' = 'idle';

  /** The URL read in flight; closing or changing source aborts it, so it never applies. */
  private _pendingLoad?: AbortController;
  private _parsedCacheText = '';
  private _parsedCacheFiles: DiffFileEntry[] = [];
  private readonly _testFilter = new DiffTestFilterController(this, {
    patterns: () => this.testPatterns,
  });

  private readonly _onWindowKeyDown = (event: KeyboardEvent) => {
    if (!this.open || event.defaultPrevented) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const key = event.key;
    if (key !== 'Escape' && key !== 'n' && key !== 'p' && key !== 'v') return;
    if (isEditableKeyboardEvent(event)) return;

    if (key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      this._close();
      return;
    }

    const visibleFiles = this._visibleFiles();
    if (visibleFiles.length === 0) return;

    const currentPath = visibleDiffSelection(visibleFiles, this._selectedPath);
    const currentIndex = currentPath
      ? visibleFiles.findIndex((file) => file.path === currentPath)
      : -1;

    if (key === 'n') {
      event.preventDefault();
      const nextIndex = stepDiffIndex(visibleFiles.length, currentIndex, 1);
      if (nextIndex >= 0) this._selectedPath = visibleFiles[nextIndex].path;
      return;
    }

    if (key === 'p') {
      event.preventDefault();
      const prevIndex = stepDiffIndex(visibleFiles.length, currentIndex, -1);
      if (prevIndex >= 0) this._selectedPath = visibleFiles[prevIndex].path;
      return;
    }

    if (key === 'v' && currentPath) {
      event.preventDefault();
      this._toggleViewed(currentPath, visibleFiles);
    }
  };

  override connectedCallback(): void {
    super.connectedCallback();
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', this._onWindowKeyDown);
    }
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this._onWindowKeyDown);
    }
    this._abortLoad();
  }

  private _abortLoad(): void {
    this._pendingLoad?.abort();
    this._pendingLoad = undefined;
    this._loading = false;
  }

  private _resetSessionReviewState(): void {
    this._viewedPaths = new Set();
    this._expandedLowSignalPaths = new Set();
    this._reviewNotes = [];
    this._notesCopyState = 'idle';
  }

  override updated(changed: Map<string, unknown>): void {
    const sourceChanged = changed.has('artifactUrl') || changed.has('diffText');
    if (changed.has('open') || sourceChanged) this._abortLoad();
    if (sourceChanged) {
      this._resetSessionReviewState();
    }
    if (!this.open && sourceChanged) {
      this._loadedText = this.diffText || '';
      this._selectedPath = '';
      this._error = '';
      this._loading = false;
    }
    if ((changed.has('open') || sourceChanged) && this.open) {
      void this._load();
    }
  }

  private _parsedFiles(): DiffFileEntry[] {
    if (this._parsedCacheText !== this._loadedText) {
      this._parsedCacheText = this._loadedText;
      this._parsedCacheFiles = parseUnifiedDiff(this._loadedText);
    }
    return this._parsedCacheFiles;
  }

  private _visibleFiles(): DiffFileEntry[] {
    return this._testFilter.split(this._parsedFiles()).visible;
  }

  private async _load(): Promise<void> {
    this._error = '';
    if (this.diffText) {
      this._loadedText = this.diffText;
      this._selectDefault();
      return;
    }
    if (!this.artifactUrl) {
      this._loadedText = '';
      this._selectedPath = '';
      return;
    }
    const pending = new AbortController();
    this._pendingLoad = pending;
    this._loading = true;
    try {
      const applyStored = async (response: Response) => {
        if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
        const text = await response.text();
        if (pending.signal.aborted) return;
        this._loadedText = text;
        this._loading = false;
        this._selectDefault();
      };
      await applyStored(
        await readStoredArtifact(this.artifactUrl, {
          signal: pending.signal,
          onStored: applyStored,
        }),
      );
    } catch (err) {
      if (pending.signal.aborted) return;
      this._loadedText = '';
      this._error = err instanceof Error ? err.message : String(err);
    } finally {
      if (this._pendingLoad === pending) {
        this._pendingLoad = undefined;
        this._loading = false;
      }
    }
  }

  private _selectDefault(): void {
    const files = this._parsedFiles();
    if (!this._selectedPath || !files.some((file) => file.path === this._selectedPath)) {
      this._selectedPath = files[0]?.path ?? '';
    }
  }

  private _toggleViewed(path: string, visibleFiles: readonly DiffFileEntry[]): void {
    const wasViewed = this._viewedPaths.has(path);
    const next = new Set(this._viewedPaths);
    if (wasViewed) {
      next.delete(path);
    } else {
      next.add(path);
    }
    this._viewedPaths = next;
    if (!wasViewed) {
      const nextPath = nextUnviewedDiffPath(
        visibleFiles.map((file) => file.path),
        path,
        next,
      );
      if (nextPath) {
        this._selectedPath = nextPath;
      }
    }
  }

  private _expandLowSignal(path: string): void {
    const next = new Set(this._expandedLowSignalPaths);
    next.add(path);
    this._expandedLowSignalPaths = next;
  }

  private _onLineComment(event: CustomEvent<DiffReviewNote>): void {
    const detail = event.detail;
    if (!detail || !detail.note.trim()) return;
    this._reviewNotes = [...this._reviewNotes, detail];
    this._notesCopyState = 'idle';
  }

  private async _copyNotesBatch(): Promise<void> {
    const markdown = formatReviewNotesBatch(this._reviewNotes);
    if (!markdown) return;
    this.dispatchEvent(
      new CustomEvent('diff-review-notes', {
        bubbles: true,
        composed: true,
        detail: { notes: this._reviewNotes, markdown },
      }),
    );
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      this._notesCopyState = 'failed';
      return;
    }
    try {
      await navigator.clipboard.writeText(markdown);
      this._notesCopyState = 'copied';
    } catch {
      // Clipboard writes can fail when permissions are denied; surface failure inline on the Copy button.
      this._notesCopyState = 'failed';
    }
  }

  private _clearNotes(): void {
    this._reviewNotes = [];
    this._notesCopyState = 'idle';
  }

  private _close(): void {
    this.dispatchEvent(new CustomEvent('diff-modal-close', { bubbles: true, composed: true }));
  }

  private _onBackdropClick(event: Event): void {
    if (event.target === event.currentTarget) this._close();
  }

  private _renderDiffTree(
    nodes: DiffTreeNode[],
    selectedPath: string | undefined,
    depth = 0,
  ): TemplateResult[] {
    return nodes.map((node): TemplateResult => {
      if (node.kind === 'folder') {
        return html`
          <div class="dvm-folder" style="--depth: ${depth}" title=${node.path}>
            <span class="dvm-folder-name">${node.name}</span>
            <span class="dvm-file-stat">${node.files} files</span>
          </div>
          ${this._renderDiffTree(node.children, selectedPath, depth + 1)}
        `;
      }
      const selected = selectedPath === node.file.path;
      const viewed = this._viewedPaths.has(node.file.path);
      const lowSignal = isLowSignalDiffPath(node.file.path);
      return html`
        <button
          class="dvm-file ${selected ? 'active' : ''} ${viewed ? 'viewed' : ''}"
          style="--depth: ${depth}"
          @click=${() => {
            this._selectedPath = node.file.path;
          }}
          title=${node.file.path}
        >
          <span class="dvm-file-check ${viewed ? 'is-viewed' : ''}" aria-hidden="true"
            >${viewed ? '✓' : '·'}</span
          >
          <span class="dvm-file-name">${node.name}</span>
          ${lowSignal ? html`<span class="dvm-low-tag">auto</span>` : nothing}
          <span class="dvm-file-stat"
            ><span class="dvm-add">+${node.file.additions}</span>
            <span class="dvm-del">-${node.file.deletions}</span></span
          >
        </button>
      `;
    });
  }

  override render() {
    if (!this.open) return nothing;
    const parsed = this._parsedFiles();
    // No keepPath here: the modal auto-selects its first file, so pinning it
    // would make a test-only diff impossible to hide. The pane simply follows
    // the first visible file.
    const split = this._testFilter.split(parsed);
    const files = split.visible;
    const selectedPath = visibleDiffSelection(files, this._selectedPath);
    const selected = files.find((file) => file.path === selectedPath);
    const tree = buildDiffTree(files);
    const total = files.reduce(
      (acc, file) => {
        acc.additions += file.additions;
        acc.deletions += file.deletions;
        return acc;
      },
      { additions: 0, deletions: 0 },
    );
    const viewedCount = files.reduce(
      (count, file) => count + (this._viewedPaths.has(file.path) ? 1 : 0),
      0,
    );
    const progressPercent = files.length > 0 ? Math.round((viewedCount / files.length) * 100) : 0;
    const allViewed = files.length > 0 && viewedCount === files.length;
    const selectedCollapsed = Boolean(
      selected &&
      isLowSignalDiffPath(selected.path) &&
      !this._expandedLowSignalPaths.has(selected.path),
    );

    return html`
      <style>
        diff-viewer-modal .dvm-backdrop {
          position: fixed;
          inset: 0;
          z-index: 1000;
          background: rgba(0, 0, 0, 0.72);
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 28px;
        }
        diff-viewer-modal .dvm-modal {
          width: min(1280px, calc(100vw - 56px));
          height: min(860px, calc(100vh - 56px));
          background: ${colors.bgBase};
          border: 1px solid #2a2a44;
          border-radius: ${radii.lg};
          box-shadow: 0 24px 80px rgba(0, 0, 0, 0.5);
          display: flex;
          flex-direction: column;
          overflow: hidden;
          font-family: ${fonts.mono};
          color: ${colors.textPrimary};
        }
        diff-viewer-modal .dvm-header {
          display: flex;
          align-items: center;
          gap: ${spacing.md};
          padding: ${spacing.md} ${spacing.lg};
          background: ${colors.bgCard};
          border-bottom: 1px solid #2a2a44;
        }
        diff-viewer-modal .dvm-progress-track {
          height: 2px;
          background: #1e1e36;
          flex-shrink: 0;
        }
        diff-viewer-modal .dvm-progress-fill {
          height: 100%;
          background: ${colors.accent};
          transition: width 160ms ease;
        }
        diff-viewer-modal .dvm-progress-fill.complete {
          background: ${colors.statusOk};
        }
        diff-viewer-modal .dvm-title {
          font-weight: 700;
          flex: 1;
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        diff-viewer-modal .dvm-progress-pill {
          font-size: 10px;
          font-weight: 700;
          font-variant-numeric: tabular-nums;
          color: ${colors.textSecondary};
          background: ${colors.bgSurface};
          border: 1px solid #2a2a44;
          border-radius: 999px;
          padding: 2px 8px;
          white-space: nowrap;
        }
        diff-viewer-modal .dvm-progress-pill.complete {
          color: ${colors.statusOk};
          border-color: rgba(0, 255, 136, 0.45);
          background: rgba(0, 255, 136, 0.12);
        }
        diff-viewer-modal .dvm-shortcuts {
          font-size: 10px;
          color: ${colors.textMuted};
          white-space: nowrap;
          opacity: 0.78;
        }
        diff-viewer-modal .dvm-stat {
          font-size: 11px;
          color: ${colors.textMuted};
          display: flex;
          align-items: center;
          gap: 6px;
          font-variant-numeric: tabular-nums;
        }
        diff-viewer-modal .dvm-add {
          color: ${colors.statusOk};
        }
        diff-viewer-modal .dvm-del {
          color: ${colors.statusFail};
        }
        diff-viewer-modal .dvm-close {
          background: transparent;
          color: ${colors.textMuted};
          border: 1px solid #2a2a44;
          border-radius: ${radii.sm};
          padding: 4px 9px;
          cursor: pointer;
          font-family: ${fonts.mono};
        }
        diff-viewer-modal .dvm-body {
          flex: 1;
          min-height: 0;
          display: grid;
          grid-template-columns: 340px minmax(0, 1fr);
        }
        diff-viewer-modal .dvm-sidebar {
          border-right: 1px solid #2a2a44;
          overflow: auto;
          background: ${colors.bgSurface};
          padding: ${spacing.sm};
        }
        diff-viewer-modal .dvm-tree-summary {
          color: ${colors.textMuted};
          font-size: 10px;
          text-transform: uppercase;
          letter-spacing: 0.08em;
          padding: 2px 6px 8px;
        }
        diff-viewer-modal .dvm-folder,
        diff-viewer-modal .dvm-file {
          padding-left: calc(6px + var(--depth, 0) * 14px);
        }
        diff-viewer-modal .dvm-folder {
          color: ${colors.textSecondary};
          font-size: 10px;
          text-transform: uppercase;
          letter-spacing: 0.06em;
          display: grid;
          grid-template-columns: minmax(0, 1fr) auto;
          gap: 8px;
          align-items: center;
          margin-top: 4px;
        }
        diff-viewer-modal .dvm-folder-name {
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        diff-viewer-modal .dvm-folder-name::before {
          content: '▾ ';
          color: ${colors.accent};
        }
        diff-viewer-modal .dvm-file {
          width: 100%;
          border: 0;
          background: transparent;
          color: ${colors.textMuted};
          padding-top: 5px;
          padding-bottom: 5px;
          padding-right: 6px;
          border-radius: ${radii.sm};
          display: flex;
          align-items: center;
          gap: 6px;
          cursor: pointer;
          text-align: left;
          font-family: ${fonts.mono};
          font-size: 11px;
        }
        diff-viewer-modal .dvm-file:hover {
          background: ${colors.bgCard};
          color: ${colors.textSecondary};
        }
        diff-viewer-modal .dvm-file.active {
          background: ${colors.accent}18;
          color: ${colors.textPrimary};
          box-shadow: inset 2px 0 0 ${colors.accent};
        }
        diff-viewer-modal .dvm-file.viewed:not(.active) {
          opacity: 0.72;
        }
        diff-viewer-modal .dvm-file-check {
          width: 12px;
          flex-shrink: 0;
          text-align: center;
          color: ${colors.textMuted};
          font-size: 10px;
          font-weight: 800;
        }
        diff-viewer-modal .dvm-file-check.is-viewed {
          color: ${colors.statusOk};
        }
        diff-viewer-modal .dvm-file-name {
          flex: 1;
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        diff-viewer-modal .dvm-low-tag {
          font-size: 9px;
          text-transform: uppercase;
          color: ${colors.textMuted};
          border: 1px solid #2a2a44;
          border-radius: 999px;
          padding: 0 5px;
          flex-shrink: 0;
        }
        diff-viewer-modal .dvm-file-stat {
          white-space: nowrap;
          font-size: 10px;
          flex-shrink: 0;
          font-variant-numeric: tabular-nums;
        }
        diff-viewer-modal .dvm-main {
          min-width: 0;
          min-height: 0;
          display: flex;
          flex-direction: column;
        }
        diff-viewer-modal .dvm-empty {
          flex: 1;
          display: flex;
          align-items: center;
          justify-content: center;
          color: ${colors.textMuted};
          font-size: 12px;
          padding: ${spacing.xl};
          text-align: center;
        }
        diff-viewer-modal .dvm-collapsed-card {
          flex: 1;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          gap: ${spacing.md};
          padding: ${spacing.xxl};
          text-align: center;
          background: ${colors.bgSurface};
        }
        diff-viewer-modal .dvm-collapsed-eyebrow {
          font-size: 10px;
          text-transform: uppercase;
          letter-spacing: 0.08em;
          color: ${colors.textMuted};
          font-weight: 700;
        }
        diff-viewer-modal .dvm-collapsed-path {
          font-size: 13px;
          font-weight: 700;
          color: ${colors.textPrimary};
        }
        diff-viewer-modal .dvm-collapsed-meta {
          font-size: 11px;
          color: ${colors.textMuted};
          font-variant-numeric: tabular-nums;
        }
        diff-viewer-modal .dvm-collapsed-actions {
          display: flex;
          gap: ${spacing.sm};
          margin-top: ${spacing.xs};
        }
        diff-viewer-modal .dvm-expand-btn {
          background: ${colors.accent};
          color: #fff;
          border: 0;
          border-radius: ${radii.sm};
          padding: 6px 14px;
          font-family: ${fonts.mono};
          font-size: 11px;
          font-weight: 700;
          cursor: pointer;
        }
        diff-viewer-modal .dvm-viewed-secondary {
          background: transparent;
          color: ${colors.textSecondary};
          border: 1px solid #2a2a44;
          border-radius: ${radii.sm};
          padding: 6px 12px;
          font-family: ${fonts.mono};
          font-size: 11px;
          font-weight: 600;
          cursor: pointer;
        }
        diff-viewer-modal .dvm-notes-bar {
          display: flex;
          align-items: center;
          gap: ${spacing.md};
          padding: 7px ${spacing.lg};
          background: #141428;
          border-top: 1px solid ${colors.accent}55;
          font-size: 11px;
          flex-shrink: 0;
        }
        diff-viewer-modal .dvm-notes-count {
          color: ${colors.textPrimary};
          font-weight: 700;
          font-variant-numeric: tabular-nums;
          white-space: nowrap;
        }
        diff-viewer-modal .dvm-notes-preview {
          flex: 1;
          min-width: 0;
          color: ${colors.textMuted};
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        diff-viewer-modal .dvm-notes-btn {
          background: ${colors.accent};
          color: #fff;
          border: 0;
          border-radius: ${radii.sm};
          padding: 4px 10px;
          font-family: ${fonts.mono};
          font-size: 11px;
          font-weight: 700;
          cursor: pointer;
        }
        diff-viewer-modal .dvm-notes-clear {
          background: transparent;
          color: ${colors.textMuted};
          border: 1px solid #2a2a44;
          border-radius: ${radii.sm};
          padding: 4px 9px;
          font-family: ${fonts.mono};
          font-size: 11px;
          cursor: pointer;
        }
        diff-viewer-modal diff-review {
          flex: 1;
          min-height: 0;
        }
      </style>
      <div class="dvm-backdrop" @click=${this._onBackdropClick}>
        <div class="dvm-modal" role="dialog" aria-modal="true" aria-label=${this.title}>
          <div class="dvm-header">
            <div class="dvm-title">${this.title}</div>
            ${files.length > 0
              ? html`<span class="dvm-progress-pill ${allViewed ? 'complete' : ''}">
                  ${viewedCount}/${files.length} viewed
                </span>`
              : nothing}
            <span class="dvm-shortcuts">n/p file · v viewed</span>
            <div class="dvm-stat">
              ${this._testFilter.renderControls(split.summary)}
              <span>${formatDiffFileCount(split)} files</span
              ><span class="dvm-add">+${total.additions}</span
              ><span class="dvm-del">-${total.deletions}</span>
            </div>
            <button class="dvm-close" @click=${this._close}>Close</button>
          </div>
          ${files.length > 0
            ? html`<div class="dvm-progress-track" aria-hidden="true">
                <div
                  class="dvm-progress-fill ${allViewed ? 'complete' : ''}"
                  style="width: ${progressPercent}%"
                ></div>
              </div>`
            : nothing}
          <div class="dvm-body">
            <div class="dvm-sidebar">
              <div class="dvm-tree-summary">Changed files</div>
              ${this._renderDiffTree(tree.children, selected?.path)}
            </div>
            <div class="dvm-main">
              ${this.notice
                ? html`<div class="dvm-empty" role="alert">${this.notice}</div>`
                : this._loading
                  ? html`<div class="dvm-empty">Loading diff…</div>`
                  : this._error
                    ? html`<div class="dvm-empty">Failed to load diff: ${this._error}</div>`
                    : selected
                      ? selectedCollapsed
                        ? html`<div class="dvm-collapsed-card">
                            <span class="dvm-collapsed-eyebrow"
                              >Generated / lockfile collapsed</span
                            >
                            <span class="dvm-collapsed-path">${selected.path}</span>
                            <span class="dvm-collapsed-meta">
                              <span class="dvm-add">+${selected.additions}</span>
                              <span class="dvm-del">-${selected.deletions}</span> · Auto-collapsed
                              to keep review focused
                            </span>
                            <div class="dvm-collapsed-actions">
                              <button
                                class="dvm-expand-btn"
                                @click=${() => this._expandLowSignal(selected.path)}
                              >
                                Expand diff
                              </button>
                              <button
                                class="dvm-viewed-secondary"
                                @click=${() => this._toggleViewed(selected.path, files)}
                              >
                                ${this._viewedPaths.has(selected.path) ? 'Viewed ✓' : 'Mark viewed'}
                              </button>
                            </div>
                          </div>`
                        : html`<diff-review
                            .diff=${selected.diff}
                            .filename=${selected.path}
                            .keyboardActive=${this.open}
                            .viewed=${this._viewedPaths.has(selected.path)}
                            .showViewedToggle=${true}
                            .additions=${selected.additions}
                            .deletions=${selected.deletions}
                            .allowComments=${true}
                            @diff-viewed-toggle=${() => this._toggleViewed(selected.path, files)}
                            @diff-line-comment=${this._onLineComment}
                          ></diff-review>`
                      : parsed.length > 0
                        ? html`<div class="dvm-empty">Only test files changed (hidden)</div>`
                        : html`<div class="dvm-empty">No diff content available.</div>`}
            </div>
          </div>
          ${this._reviewNotes.length > 0
            ? html`<div class="dvm-notes-bar">
                <span class="dvm-notes-count">
                  ${this._reviewNotes.length} review
                  note${this._reviewNotes.length === 1 ? '' : 's'}
                </span>
                <span class="dvm-notes-preview">
                  Latest:
                  ${this._reviewNotes[this._reviewNotes.length - 1].filename}${this._reviewNotes[
                    this._reviewNotes.length - 1
                  ].lineNumber !== null
                    ? `:${this._reviewNotes[this._reviewNotes.length - 1].lineNumber}`
                    : ''}
                  — ${this._reviewNotes[this._reviewNotes.length - 1].note}
                </span>
                <button class="dvm-notes-btn" @click=${() => void this._copyNotesBatch()}>
                  ${this._notesCopyState === 'copied'
                    ? 'Copied ✓'
                    : this._notesCopyState === 'failed'
                      ? 'Copy failed'
                      : 'Copy notes'}
                </button>
                <button class="dvm-notes-clear" @click=${this._clearNotes}>Clear</button>
              </div>`
            : nothing}
        </div>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'diff-viewer-modal': DiffViewerModal;
  }
}
