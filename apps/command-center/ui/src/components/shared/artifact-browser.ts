import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { artifactTreeFileTypeBadge } from '@farmslot/protocol/artifact-tree';

import './media-lightbox.js';
import './artifact-content-search.js';
import './artifact-content-preview.js';

import { colors, fonts } from '../../styles/theme-tokens.js';
import { formatBytes } from '../../utils/format.js';
import { gatewayHttpOrigin } from '../../utils/gateway-origin.js';
import {
  ARTIFACT_TYPES,
  type ArtifactType,
  workspaceArtifactTypeCounts,
  workspaceArtifactTypeLabel,
} from '../workspace/workspace-artifacts.js';

import {
  artifactBrowserAncestorKeys,
  artifactBrowserExpandableKeys,
  artifactBrowserFolderCount,
  artifactBrowserHighlightSegments,
  type ArtifactBrowserItem,
  artifactBrowserKeyAction,
  type ArtifactBrowserKeyFile,
  artifactBrowserKeyFiles,
  artifactBrowserMatches,
  artifactBrowserNodeKey,
  type ArtifactBrowserRow,
  artifactBrowserRows,
  artifactBrowserTree,
  type ArtifactBrowserView,
  emptyArtifactBrowserView,
} from './artifact-browser-model.js';
import { gatewayMediaSrc } from './gateway-media-src.js';
import type { LightboxItem } from './media-lightbox-types.js';

/** Below this many files the list needs no search or type filters. */
const TOOLBAR_MIN_FILES = 9;
/** From this width the selected file previews beside the tree instead of in the host viewer. */
const SPLIT_MIN_WIDTH = 720;

/**
 * Folder tree over a run's artifacts with search and type filters. Opening a
 * file emits `artifact-open` with its index in `artifacts`; the host decides
 * how to show it.
 */
@customElement('artifact-browser')
export class ArtifactBrowser extends LitElement {
  @property({ attribute: false }) artifacts: readonly ArtifactBrowserItem[] = [];
  /** URL of the artifact at this index in `artifacts`. */
  @property({ attribute: false }) artifactHref?: (index: number) => string;
  /** Hosts may bind the same view to their route; other browsers keep local state. */
  @property({ attribute: false }) viewState?: ArtifactBrowserView;
  /** When true, clicking a file always delegates previewing to the host via `artifact-open`. */
  @property({ type: Boolean }) treeOnly = false;
  /** When true, always show search & filter toolbar even for small artifact lists. */
  @property({ type: Boolean }) alwaysShowToolbar = false;
  /** Optional path highlighted as selected in `treeOnly` hosts without binding full `viewState`. */
  @property() selectedPath = '';
  @state() private localView = emptyArtifactBrowserView();
  /** Uncontrolled hosts may list the same path from several runs. */
  @state() private localSelected: number | null = null;
  /** Folders and attempt groups the user opened or closed, by node key. */
  @state() private toggled = new Map<string, boolean>();
  @state() private wide = false;
  @state() private sizeKnown = false;
  /** Node key of the tree row that holds keyboard focus. */
  @state() private focusedKey: string | null = null;
  private readonly resizeObserver = new ResizeObserver(([entry]) => {
    if (!entry) return;
    this.wide = entry.contentRect.width >= SPLIT_MIN_WIDTH;
    this.sizeKnown = true;
    if (!this.viewState && this.wide && this.localView.preview)
      this.localView = { ...this.localView, preview: false };
  });
  private previewItems: { source: readonly ArtifactBrowserItem[]; items: LightboxItem[] } | null =
    null;
  private selectionCache?: {
    source: readonly ArtifactBrowserItem[];
    path: string;
    index: number | null;
  };
  private overlayWasOpen = false;

  private get view(): ArtifactBrowserView {
    return this.viewState ?? this.localView;
  }

  private get query(): string {
    return this.view.query;
  }
  private get types(): ReadonlySet<ArtifactType> {
    return this.view.types;
  }
  private get overlay(): boolean {
    return this.sizeKnown && this.view.preview && !this.wide;
  }
  private get selected(): number | null {
    if (!this.viewState) return this.localSelected;
    const path = this.view.path;
    if (!path) return null;
    if (this.selectionCache?.source !== this.artifacts || this.selectionCache.path !== path) {
      const index = this.artifacts.findIndex((artifact) => artifact.path === path);
      this.selectionCache = { source: this.artifacts, path, index: index < 0 ? null : index };
    }
    return this.selectionCache.index;
  }

  private updateView(patch: Partial<ArtifactBrowserView>, replace = false): void {
    const view = { ...this.view, ...patch };
    if (!this.viewState) this.localView = view;
    this.dispatchEvent(
      new CustomEvent('artifact-browser-change', {
        detail: { view, replace },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private selectFile(
    index: number,
    preview = this.view.preview,
    replace = false,
    line?: number,
    bundleDigest?: string,
    contentSha256?: string,
  ): void {
    if (!this.viewState) this.localSelected = index;
    this.updateView(
      {
        path: this.artifacts[index]?.path ?? null,
        preview,
        ...(line !== undefined || this.view.line !== undefined
          ? { line, bundleDigest, contentSha256 }
          : {}),
      },
      replace,
    );
  }

  static styles = css`
    :host {
      display: block;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: 12px;
    }
    .frame {
      container-type: inline-size;
    }
    .toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      margin-bottom: 8px;
    }
    .search {
      flex: 1 1 220px;
      min-height: 32px;
      padding: 4px 8px;
      font: inherit;
      color: ${unsafeCSS(colors.textPrimary)};
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 4px;
    }
    .chips {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
    }
    .chip {
      min-height: 32px;
      padding: 4px 10px;
      font: inherit;
      color: ${unsafeCSS(colors.textMuted)};
      background: transparent;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 999px;
      cursor: pointer;
    }
    .chip[aria-pressed='true'] {
      color: ${unsafeCSS(colors.textPrimary)};
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.accent)}22;
    }
    .chip span {
      color: ${unsafeCSS(colors.textMuted)};
      margin-left: 4px;
    }
    .match-count {
      color: ${unsafeCSS(colors.textMuted)};
    }
    .tree-controls {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 6px;
      font-size: 11px;
      color: ${unsafeCSS(colors.textMuted)};
    }
    .tree-control-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .tree-action-btn {
      padding: 2px 8px;
      font: inherit;
      font-size: 11px;
      color: ${unsafeCSS(colors.textSecondary)};
      background: transparent;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: 4px;
      cursor: pointer;
    }
    .tree-action-btn:hover {
      color: ${unsafeCSS(colors.textPrimary)};
      border-color: ${unsafeCSS(colors.accent)};
    }
    .tree {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    .row {
      display: flex;
      align-items: center;
      gap: 6px;
      min-height: 28px;
      padding-right: 6px;
      border-radius: 4px;
      position: relative;
    }
    .row.folder-row {
      background: ${unsafeCSS(colors.bgSurface)}66;
      margin-top: 2px;
    }
    .row:hover {
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .row:focus-visible {
      outline: 1px solid ${unsafeCSS(colors.accent)};
      outline-offset: -1px;
    }
    .toggle {
      display: flex;
      align-items: center;
      gap: 6px;
      flex: 1;
      min-width: 0;
      min-height: inherit;
      padding: 0;
      font: inherit;
      color: ${unsafeCSS(colors.textPrimary)};
      font-weight: 600;
      text-align: left;
      background: transparent;
      border: 0;
      cursor: pointer;
    }
    .chevron {
      width: 12px;
      flex: none;
      text-align: center;
      color: ${unsafeCSS(colors.textMuted)};
    }
    .folder-icon {
      flex: none;
      color: ${unsafeCSS(colors.statusWarn)};
      font-size: 11px;
    }
    .attempts-icon {
      flex: none;
      color: ${unsafeCSS(colors.accent)};
      font-size: 11px;
    }
    .folder-count {
      margin-left: auto;
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 600;
      color: ${unsafeCSS(colors.textMuted)};
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .file-badge {
      flex: none;
      padding: 1px 5px;
      border-radius: 3px;
      font-size: 9px;
      font-weight: 700;
      letter-spacing: 0.03em;
      color: ${unsafeCSS(colors.textSecondary)};
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
    }
    .file-badge.type-image,
    .file-badge.type-video {
      color: ${unsafeCSS(colors.accent)};
      border-color: ${unsafeCSS(colors.accent)}44;
    }
    .file-badge.type-diff {
      color: ${unsafeCSS(colors.statusWarn)};
      border-color: ${unsafeCSS(colors.statusWarn)}44;
    }
    .file-badge.type-markdown {
      color: ${unsafeCSS(colors.statusOk)};
      border-color: ${unsafeCSS(colors.statusOk)}44;
    }
    .depth-guide {
      width: 12px;
      align-self: stretch;
      flex: none;
      border-left: 1px solid ${unsafeCSS(colors.bgCardHover)};
      margin-left: 4px;
    }
    .file {
      flex: 1;
      align-self: stretch;
      display: flex;
      align-items: center;
      min-width: 0;
      color: ${unsafeCSS(colors.accent)};
      text-decoration: none;
    }
    .file-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .file:hover {
      text-decoration: underline;
    }
    .meta {
      flex: none;
      color: ${unsafeCSS(colors.textMuted)};
    }
    mark {
      color: inherit;
      background: ${unsafeCSS(colors.accent)}44;
      border-radius: 2px;
    }
    .empty {
      color: ${unsafeCSS(colors.textMuted)};
      padding: 8px 0;
    }
    .key-files {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      margin-bottom: 8px;
    }
    .row.selected {
      background: ${unsafeCSS(colors.accent)}22;
    }
    .split {
      display: grid;
      grid-template-columns: minmax(240px, 34%) minmax(0, 1fr);
      gap: 12px;
      height: min(78vh, 960px);
    }
    .browse {
      min-height: 0;
      overflow: auto;
    }
    .preview {
      display: block;
      min-height: 0;
    }
    .overlay-scrim {
      position: fixed;
      inset: 0;
      z-index: 54;
      background: rgba(0, 0, 0, 0.45);
    }
    .overlay {
      position: fixed;
      top: env(safe-area-inset-top, 0px);
      right: 0;
      bottom: 0;
      z-index: 55;
      display: flex;
      flex-direction: column;
      width: min(760px, 100vw);
      background: ${unsafeCSS(colors.bgBase)};
      border-left: 1px solid ${unsafeCSS(colors.bgCardHover)};
      outline: none;
    }
    .overlay-bar {
      display: flex;
      justify-content: flex-end;
      padding: 6px 8px;
    }
    .overlay .preview {
      flex: 1;
    }
    @container (max-width: 480px) {
      .search {
        flex-basis: 100%;
      }
      .row {
        min-height: 44px;
      }
      .file + .meta {
        display: none;
      }
    }
    @media (pointer: coarse) {
      .row,
      .chip,
      .search {
        min-height: 44px;
      }
    }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    this.resizeObserver.observe(this);
    this.addEventListener('keydown', this.onHostKey);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this.resizeObserver.disconnect();
    this.removeEventListener('keydown', this.onHostKey);
  }

  private get filtering(): boolean {
    return Boolean(this.query.trim()) || this.types.size > 0;
  }

  private isOpen = (key: string, soleChild: boolean): boolean =>
    this.toggled.get(key) ?? (this.filtering || soleChild);

  private toggle(key: string, open: boolean) {
    this.toggled = new Map(this.toggled).set(key, !open);
  }

  private setAllExpanded(keys: readonly string[], open: boolean) {
    const next = new Map(this.toggled);
    for (const key of keys) next.set(key, open);
    this.toggled = next;
  }

  private clearFilters() {
    this.updateView({ query: '', types: new Set<ArtifactType>() }, true);
  }

  private toggleType(type: ArtifactType) {
    const types = new Set(this.types);
    if (!types.delete(type)) types.add(type);
    this.updateView({ types });
  }

  private open(index: number, event?: Event) {
    event?.preventDefault();
    if (this.treeOnly) {
      if (!this.viewState) this.localSelected = index;
      this.dispatchEvent(
        new CustomEvent('artifact-open', {
          detail: { index },
          bubbles: true,
          composed: true,
        }),
      );
      return;
    }
    this.selectFile(index, this.viewState ? true : !this.wide);
  }

  /** Closing hands focus back to the file it previewed. */
  private async closeOverlay() {
    this.updateView({ preview: false });
    await this.updateComplete;
    this.renderRoot.querySelector<HTMLElement>('.row[tabindex="0"]')?.focus();
  }

  private async showOverlay() {
    await this.updateComplete;
    this.renderRoot.querySelector<HTMLElement>('.overlay')?.focus();
  }

  private lastRevealedPath: string | null = null;

  protected updated(): void {
    if (this.overlay && !this.overlayWasOpen) void this.showOverlay();
    this.overlayWasOpen = this.overlay;
    const activePath = this.treeOnly ? this.selectedPath : (this.viewState?.path ?? '');
    if (!activePath) {
      this.lastRevealedPath = null;
      return;
    }
    if (activePath !== this.lastRevealedPath && this.artifacts.length > 0) {
      const tree = artifactBrowserTree(this.artifacts, { query: this.query, types: this.types });
      const ancestors = artifactBrowserAncestorKeys(tree, activePath);
      const presentAtRoot = tree.children.some(
        (child) => child.kind === 'file' && child.artifact.path === activePath,
      );
      if (ancestors.length > 0 || presentAtRoot) {
        this.lastRevealedPath = activePath;
        if (ancestors.length > 0) {
          const next = new Map(this.toggled);
          let changed = false;
          for (const key of ancestors) {
            if (next.get(key) !== true) {
              next.set(key, true);
              changed = true;
            }
          }
          if (changed) this.toggled = next;
        }
      }
    }
  }

  private renderPreview(selected: number) {
    if (this.viewState?.path && this.selected === null)
      return html`<div class="preview empty" role="status">
        File unavailable: ${this.viewState.path}
      </div>`;
    if (this.view.contentQuery !== undefined && !this.view.line)
      return html`<div class="preview empty">Select a matching line to preview it.</div>`;
    if (this.view.contentQuery !== undefined && this.view.line && this.selected !== null) {
      const file = this.artifacts[this.selected];
      const url = new URL(this.artifactHref?.(this.selected) ?? '', gatewayHttpOrigin());
      const pinnedBundle = url.searchParams.get('bundleDigest')?.trim().toLowerCase();
      const requestedBundle = this.view.bundleDigest?.trim().toLowerCase();
      if (requestedBundle) {
        if (pinnedBundle && pinnedBundle !== requestedBundle) {
          return html`<div class="preview empty" role="status">
            File unavailable: conflicting snapshot bundle.
          </div>`;
        }
        url.searchParams.set('bundleDigest', this.view.bundleDigest!);
      }
      if (this.view.contentSha256) url.searchParams.set('v', this.view.contentSha256);
      return html`<artifact-content-preview
        class="preview"
        .url=${url.toString()}
        .path=${file.path}
        .line=${this.view.line}
        .sha256=${this.view.contentSha256 ?? ''}
      ></artifact-content-preview>`;
    }
    return html`<media-lightbox
      class="preview"
      embedded
      open
      .items=${this.lightboxItems()}
      .selectedIndex=${selected}
      @lightbox-expand=${() => this.openInHost(selected)}
      @lightbox-navigate=${(event: CustomEvent<{ index: number }>) =>
        this.selectFile(event.detail.index)}
    ></media-lightbox>`;
  }

  private openInHost(index: number) {
    // The host's viewer sits under this panel otherwise.
    this.updateView({ preview: false }, true);
    this.dispatchEvent(
      new CustomEvent('artifact-open', {
        detail: { index },
        bubbles: true,
        composed: true,
      }),
    );
  }

  /** One viewer item per artifact, so a tree index is also the viewer index. */
  private lightboxItems(): LightboxItem[] {
    if (this.previewItems?.source !== this.artifacts)
      this.previewItems = {
        source: this.artifacts,
        items: this.artifacts.map((artifact, index) => ({
          url: this.artifactHref?.(index) ?? '',
          path: artifact.path,
          purpose: artifact.purpose,
          ...(artifact.sha256 ? { sha256: artifact.sha256 } : {}),
          ...(artifact.expectedDiffHash ? { expectedDiffHash: artifact.expectedDiffHash } : {}),
          ...(artifact.expectedDiffUntrackedFiles
            ? { expectedDiffUntrackedFiles: artifact.expectedDiffUntrackedFiles }
            : {}),
        })),
      };
    return this.previewItems.items;
  }

  private renderKeyFiles() {
    const keyFiles = this.keyFiles();
    if (!keyFiles.length) return nothing;
    return html`<div class="key-files" role="group" aria-label="Key files">
      ${keyFiles.map(
        (file) =>
          html`<button
            class="chip"
            aria-pressed=${this.wide && this.currentSelection() === file.index}
            title=${this.artifacts[file.index]?.path ?? ''}
            @click=${() => this.open(file.index)}
          >
            ${file.label}
          </button>`,
      )}
    </div>`;
  }

  private keyFileCache?: {
    source: readonly ArtifactBrowserItem[];
    files: ArtifactBrowserKeyFile[];
  };

  /** Computed once per artifact list: every row asks for the selection. */
  private keyFiles(): ArtifactBrowserKeyFile[] {
    if (this.keyFileCache?.source !== this.artifacts)
      this.keyFileCache = {
        source: this.artifacts,
        files: artifactBrowserKeyFiles(this.artifacts),
      };
    return this.keyFileCache.files;
  }

  private currentSelection(): number {
    return this.selected ?? (this.viewState?.path ? -1 : (this.keyFiles()[0]?.index ?? 0));
  }

  private highlight(name: string) {
    const segments = artifactBrowserHighlightSegments(name, this.query);
    if (segments.length === 1 && !segments[0]?.match) return name;
    return html`${segments.map((seg) => (seg.match ? html`<mark>${seg.text}</mark>` : seg.text))}`;
  }

  private renderContentSearchToggle() {
    return html`<button
      class="chip"
      data-testid="artifact-search-toggle"
      aria-pressed=${this.view.contentQuery !== undefined}
      @click=${() =>
        this.updateView(
          {
            contentQuery: this.view.contentQuery === undefined ? '' : undefined,
            line: undefined,
            bundleDigest: undefined,
            contentSha256: undefined,
          },
          true,
        )}
    >
      Search contents
    </button>`;
  }

  private renderToolbar(shown: number) {
    const counts = workspaceArtifactTypeCounts(this.artifacts);
    return html`<div class="toolbar">
      <input
        class="search"
        type="search"
        placeholder="Filter files"
        aria-label="Filter files"
        .value=${this.query}
        @input=${(event: Event) =>
          this.updateView({ query: (event.target as HTMLInputElement).value }, true)}
        @keydown=${(event: KeyboardEvent) => this.onSearchKey(event)}
      />
      ${this.treeOnly ? nothing : this.renderContentSearchToggle()}
      <div class="chips" role="group" aria-label="File types">
        ${ARTIFACT_TYPES.filter((type) => counts[type] > 0 || this.types.has(type)).map(
          (type) =>
            html`<button
              class="chip"
              aria-pressed=${this.types.has(type)}
              @click=${() => this.toggleType(type)}
            >
              ${workspaceArtifactTypeLabel(type)}<span>${counts[type]}</span>
            </button>`,
        )}
      </div>
      ${this.filtering
        ? html`<span class="match-count">${shown} of ${this.artifacts.length}</span>
            <button class="tree-action-btn" type="button" @click=${() => this.clearFilters()}>
              Reset
            </button>`
        : nothing}
    </div>`;
  }

  private renderTreeControls(
    folderCount: number,
    fileCount: number,
    expandableKeys: readonly string[],
  ) {
    if (!expandableKeys.length) return nothing;
    return html`<div class="tree-controls">
      <span>
        ${folderCount > 0
          ? `${folderCount} folder${folderCount === 1 ? '' : 's'} · `
          : ''}${fileCount}
        file${fileCount === 1 ? '' : 's'}
      </span>
      <div class="tree-control-actions">
        <button
          class="tree-action-btn"
          type="button"
          data-testid="artifact-tree-expand-all"
          @click=${() => this.setAllExpanded(expandableKeys, true)}
        >
          Expand all
        </button>
        <button
          class="tree-action-btn"
          type="button"
          data-testid="artifact-tree-collapse-all"
          @click=${() => this.setAllExpanded(expandableKeys, false)}
        >
          Collapse all
        </button>
      </div>
    </div>`;
  }

  private onTreeKey(event: KeyboardEvent, rows: ArtifactBrowserRow<ArtifactBrowserItem>[]) {
    const action = artifactBrowserKeyAction(rows, this.focusedRow(rows), event.key);
    const row = action && rows[action.row];
    if (!action || !row) return;
    event.preventDefault();
    const { node } = row;
    if (action.kind === 'toggle') {
      this.toggle(artifactBrowserNodeKey(node), row.open);
    } else if (action.kind === 'open' && node.kind === 'file') {
      if (this.wide) this.openInHost(node.index);
      else this.open(node.index);
    } else if (action.kind === 'focus') {
      void this.focusRow(node);
      if (this.wide && node.kind === 'file') this.selectFile(node.index, this.view.preview, true);
    }
  }

  private focusedRow(rows: ArtifactBrowserRow<ArtifactBrowserItem>[]): number {
    const byKey = rows.findIndex(({ node }) => artifactBrowserNodeKey(node) === this.focusedKey);
    if (byKey >= 0) return byKey;
    const selected = this.currentSelection();
    return Math.max(
      0,
      rows.findIndex(({ node }) => node.kind === 'file' && node.index === selected),
    );
  }

  private async focusRow(node: ArtifactBrowserRow<ArtifactBrowserItem>['node']) {
    const key = artifactBrowserNodeKey(node);
    this.focusedKey = key;
    await this.updateComplete;
    const row = [...this.renderRoot.querySelectorAll<HTMLElement>('.row')].find(
      (element) => element.dataset.key === key,
    );
    row?.focus();
    row?.scrollIntoView({ block: 'nearest' });
  }

  private onSearchKey(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    this.updateView({ query: '' }, true);
    this.renderRoot.querySelector<HTMLElement>('.row[tabindex="0"]')?.focus();
  }

  private onHostKey = (event: KeyboardEvent) => {
    const path = event.composedPath();
    const typing = path.some(
      (target) =>
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable),
    );
    if (event.key !== '/' || typing || this.overlay) return;
    const search = this.renderRoot.querySelector<HTMLInputElement>('.search');
    if (!search) return;
    event.preventDefault();
    search.focus();
  };

  private renderRow(
    { node, depth, open }: ArtifactBrowserRow<ArtifactBrowserItem>,
    focused: boolean,
  ) {
    const indent = `padding-left:${depth * 14 + 4}px`;
    const key = artifactBrowserNodeKey(node);
    if (node.kind === 'file') {
      const { artifact } = node;
      const url = this.artifactHref?.(node.index) ?? '#';
      const selected = this.treeOnly
        ? this.selectedPath
          ? artifact.path === this.selectedPath
          : node.index === this.localSelected
        : this.wide && node.index === this.currentSelection();
      return html`<li
        class="row ${selected ? 'selected' : ''}"
        role="treeitem"
        aria-selected=${selected}
        tabindex=${focused ? 0 : -1}
        data-key=${key}
        style=${indent}
        @click=${() => (this.focusedKey = key)}
      >
        <span class="chevron"></span>
        <span class="file-badge type-${node.type}">${artifactTreeFileTypeBadge(node.type)}</span>
        <a
          class="file"
          tabindex="-1"
          href=${gatewayMediaSrc(url)}
          title=${artifact.path}
          @click=${(event: Event) => this.open(node.index, event)}
          ><span class="file-name">${this.highlight(node.name)}</span></a
        >
        <span class="meta"
          >${artifact.purpose && artifact.purpose !== 'other'
            ? `${artifact.purpose} · `
            : ''}${artifact.sizeBytes != null ? formatBytes(artifact.sizeBytes) : ''}</span
        >
      </li>`;
    }
    const count = node.kind === 'folder' ? node.fileCount : node.files.length;
    return html`<li
      class="row ${node.kind === 'folder' ? 'folder-row' : ''}"
      role="treeitem"
      aria-expanded=${open}
      tabindex=${focused ? 0 : -1}
      data-key=${key}
      style=${indent}
      @click=${() => (this.focusedKey = key)}
    >
      <button class="toggle" tabindex="-1" @click=${() => this.toggle(key, open)}>
        <span class="chevron">${open ? '▾' : '▸'}</span>
        <span class=${node.kind === 'folder' ? 'folder-icon' : 'attempts-icon'} aria-hidden="true"
          >${node.kind === 'folder' ? (open ? '📂' : '📁') : '⧉'}</span
        >
        <span>
          ${node.kind === 'folder'
            ? html`${this.highlight(node.name)}/`
            : this.highlight(node.name)}
        </span>
        <span class="folder-count">${node.kind === 'folder' ? count : `${count} attempts`}</span>
      </button>
    </li>`;
  }

  render() {
    const tree = artifactBrowserTree(this.artifacts, { query: this.query, types: this.types });
    const rows = artifactBrowserRows(tree, this.isOpen);
    const expandableKeys = artifactBrowserExpandableKeys(tree);
    const folderCount = artifactBrowserFolderCount(tree);
    const focusedRow = this.focusedRow(rows);
    const showToolbar =
      this.alwaysShowToolbar ||
      this.artifacts.length >= TOOLBAR_MIN_FILES ||
      this.filtering ||
      this.view.contentQuery !== undefined;
    const browse = html`
      ${this.view.contentQuery === undefined ? this.renderKeyFiles() : nothing}
      ${showToolbar
        ? this.renderToolbar(tree.fileCount)
        : this.artifacts.length && !this.treeOnly
          ? this.renderContentSearchToggle()
          : nothing}
      ${this.view.contentQuery === undefined
        ? this.renderTreeControls(folderCount, tree.fileCount, expandableKeys)
        : nothing}
      ${this.view.contentQuery !== undefined
        ? html`<artifact-content-search
            .links=${this.artifacts.flatMap((file, index) =>
              artifactBrowserMatches(file, { query: this.query, types: this.types })
                ? [this.artifactHref?.(index) ?? '']
                : [],
            )}
            .query=${this.view.contentQuery}
            @content-search-query=${(event: CustomEvent<{ query: string }>) =>
              this.updateView({ contentQuery: event.detail.query, line: undefined }, true)}
            @content-search-open=${(
              event: CustomEvent<{
                path: string;
                line: number;
                bundleDigest: string;
                sha256?: string;
              }>,
            ) => {
              const hit = event.detail;
              const index = this.artifacts.findIndex((file) => file.path === hit.path);
              if (index >= 0) {
                if (this.treeOnly) this.open(index);
                else this.selectFile(index, true, false, hit.line, hit.bundleDigest, hit.sha256);
              }
            }}
          ></artifact-content-search>`
        : rows.length
          ? html`<ul
              class="tree"
              role="tree"
              aria-label="Files"
              @keydown=${(event: KeyboardEvent) => this.onTreeKey(event, rows)}
            >
              ${rows.map((row, index) => this.renderRow(row, index === focusedRow))}
            </ul>`
          : html`<div class="empty">No files match.</div>`}
    `;
    if (this.treeOnly) return html`<div class="frame">${browse}</div>`;
    const selected = this.currentSelection();
    if (this.wide)
      return html`<div class="frame">
        <div class="split">
          <div class="browse">${browse}</div>
          ${this.renderPreview(selected)}
        </div>
      </div>`;
    return html`<div class="frame">${browse}</div>
      ${this.overlay
        ? html`<div class="overlay-scrim" @click=${() => this.closeOverlay()}></div>
            <aside
              class="overlay"
              role="dialog"
              aria-label="File preview"
              tabindex="-1"
              @keydown=${(event: KeyboardEvent) => {
                if (event.key !== 'Escape') return;
                event.stopPropagation();
                this.closeOverlay();
              }}
            >
              <div class="overlay-bar">
                <button class="chip" @click=${() => this.closeOverlay()}>Close</button>
              </div>
              ${this.renderPreview(selected)}
            </aside>`
        : nothing}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'artifact-browser': ArtifactBrowser;
  }
}
