import { html, nothing } from 'lit';

import type { NativeWorkspaceExternalSource } from '@farmslot/protocol';

import { type EditorId, EDITORS, getEditorOption } from '../../../utils/editor-links.js';
import type { FileEntry } from '../../workspace/file-tree.js';
import { renderWorkspaceCwdBadge } from '../native-session-cwd-chip.js';

import { isBinaryMediaPath, isSvgPath, type WorkspaceSvgView } from './workspace-media.js';
import {
  changeStatusColor,
  countContentLines,
  type DiffStat,
  formatByteSize,
  isMarkdownPath,
  type NativeGitStatus,
  normalizeGitStatus,
  splitFilePath,
  utf8ByteLength,
} from './workspace-tree.js';

export interface WorkspaceHeaderContext {
  tab: 'files' | 'changes';
  changeCount: number;
  hasReadError: boolean;
  canOpenEditor: boolean;
  isRemoteHost: boolean;
  editor: EditorId;
  editorTargetTitle: string;
  sessionCwd?: string;
  copiedCwd?: boolean;
  onCopyCwd?: () => void;
  testFilterControls: unknown;
  onSwitchTab: (tab: 'files' | 'changes') => void;
  onRetry: () => void;
  onRefresh: () => void;
  onOpenEditor: () => void;
  onSelectEditor: (id: EditorId) => void;
}

export function renderWorkspaceHeader(ctx: WorkspaceHeaderContext) {
  const activeEditor = getEditorOption(ctx.editor);
  return html`<header class="ws-header">
    <span class="ws-title">Workspace</span>
    ${renderWorkspaceCwdBadge({
      sessionCwd: ctx.sessionCwd,
      copied: ctx.copiedCwd,
      onCopy: ctx.onCopyCwd,
    })}
    <div class="ws-tablist" role="tablist" aria-label="Workspace views">
      <button
        role="tab"
        aria-selected=${ctx.tab === 'changes'}
        @click=${() => ctx.onSwitchTab('changes')}
      >
        Changes${ctx.changeCount > 0
          ? html`<span class="ws-count-badge">${ctx.changeCount}</span>`
          : nothing}
      </button>
      <button
        role="tab"
        aria-selected=${ctx.tab === 'files'}
        @click=${() => ctx.onSwitchTab('files')}
      >
        Files
      </button>
    </div>
    ${ctx.hasReadError
      ? html`<button data-testid="workspace-retry" @click=${ctx.onRetry}>Retry</button>`
      : nothing}
    ${ctx.testFilterControls}
    <div class="ws-header-right">
      <button
        class="ws-icon-btn"
        data-testid="workspace-refresh"
        title="Refresh workspace"
        @click=${ctx.onRefresh}
      >
        ↻
      </button>
      ${ctx.canOpenEditor
        ? html`
            <button
              class="ws-editor-open"
              data-testid="workspace-open-editor"
              title=${ctx.editorTargetTitle}
              @click=${ctx.onOpenEditor}
            >
              Open in ${activeEditor.label}${ctx.isRemoteHost ? ' (SSH)' : ''}
            </button>
            <div class="ws-segmented" role="group" aria-label="Preferred editor">
              ${EDITORS.map(
                (option) => html`
                  <button
                    class=${ctx.editor === option.id ? 'active' : ''}
                    data-testid=${`workspace-editor-${option.id}`}
                    aria-pressed=${ctx.editor === option.id}
                    @click=${() => ctx.onSelectEditor(option.id)}
                  >
                    ${option.label}
                  </button>
                `,
              )}
            </div>
          `
        : nothing}
    </div>
  </header>`;
}

export function renderQuickFilterBar(
  query: string,
  onInput: (value: string) => void,
  onClear: () => void,
) {
  return html`<div class="filter-bar">
    <input
      class="filter-input"
      type="search"
      data-testid="workspace-filter"
      aria-label="Filter files"
      placeholder="Filter files…"
      .value=${query}
      @input=${(event: InputEvent) => onInput((event.target as HTMLInputElement).value)}
      @keydown=${(event: KeyboardEvent) => {
        if (event.key === 'Escape' && query) {
          event.preventDefault();
          onClear();
        }
      }}
    />
    ${query
      ? html`<button
          class="filter-clear"
          data-testid="workspace-filter-clear"
          title="Clear filter (Esc)"
          @click=${onClear}
        >
          ×
        </button>`
      : nothing}
  </div>`;
}

export interface VisibleChangeRow {
  path: string;
  status: string;
}

export interface ChangesNavContext {
  hasChangesResult: boolean;
  rows: readonly VisibleChangeRow[];
  totalCount: number;
  hiddenCount: number;
  repository?: boolean;
  truncated?: boolean;
  selected: string;
  filterQuery: string;
  diffStatFor: (path: string) => DiffStat | undefined;
  onSelect: (path: string) => void;
  onHoverStart: (path: string) => void;
  onHoverEnd: (path: string) => void;
}

export function renderChangesNav(ctx: ChangesNavContext) {
  if (ctx.hasChangesResult && ctx.totalCount === 0) {
    return html`<p class="empty">
      ${ctx.repository === false
        ? 'Not a git repository: no file changes to show.'
        : 'No workspace changes.'}
    </p>`;
  }
  if (!ctx.hasChangesResult && ctx.rows.length === 0) {
    return nothing;
  }
  if (ctx.hiddenCount > 0 && ctx.rows.length === 0 && !ctx.filterQuery.trim()) {
    return html`<p class="empty">Only test files changed (hidden).</p>`;
  }
  if (ctx.rows.length === 0 && ctx.filterQuery.trim()) {
    return html`<p class="empty">No matching changed files.</p>`;
  }
  return html`${ctx.rows.map((entry) => {
    const status = normalizeGitStatus(entry.status);
    const color = changeStatusColor(status);
    const { dir, base } = splitFilePath(entry.path);
    const stat = ctx.diffStatFor(entry.path);
    return html`<button
      class="change-row ${ctx.selected === entry.path ? 'selected' : ''}"
      data-path=${entry.path}
      title=${entry.path}
      @click=${() => ctx.onSelect(entry.path)}
      @pointerenter=${() => ctx.onHoverStart(entry.path)}
      @pointerleave=${() => ctx.onHoverEnd(entry.path)}
    >
      <span class="change-status" style="color:${color}; background:${color}22">${status}</span>
      <span class="change-path">
        <span class="change-name">${base}</span>
        ${dir ? html`<span class="change-dir">${dir}</span>` : nothing}
      </span>
      ${stat && (stat.additions > 0 || stat.deletions > 0)
        ? html`<span class="change-stats">
            ${stat.additions > 0 ? html`<span class="stat-add">+${stat.additions}</span>` : nothing}
            ${stat.deletions > 0 ? html`<span class="stat-del">-${stat.deletions}</span>` : nothing}
          </span>`
        : nothing}
    </button>`;
  })}
  ${ctx.truncated
    ? html`<p class="ws-scope">
        First ${ctx.totalCount} changed files shown. Use Files to inspect other paths.
      </p>`
    : nothing}`;
}

export interface FilesNavContext {
  directory: string;
  entries: FileEntry[];
  gitStatus: Map<string, NativeGitStatus>;
  selected: string;
  disableUrlSync: boolean;
  expandAll: boolean;
  truncated?: boolean;
  onParentDir: () => void;
  onSelectFile: (path: string) => void;
  onExpandDir: (path: string) => void;
  onCollapseDir: (path: string) => void;
  onHoverStart: (path: string) => void;
  onHoverEnd: (path: string) => void;
  onCopyPath: (path: string) => void;
}

export function renderFilesNav(ctx: FilesNavContext) {
  return html`
    ${ctx.directory !== '.'
      ? html`<button class="parent-dir-btn" @click=${ctx.onParentDir}>
          ← Parent directory (${ctx.directory})
        </button>`
      : nothing}
    <file-tree
      .entries=${ctx.entries}
      .gitStatus=${ctx.gitStatus}
      .selectedPath=${ctx.selected}
      .disableUrlSync=${ctx.disableUrlSync}
      .expandAll=${ctx.expandAll}
      .readOnly=${true}
      @file-select=${(event: CustomEvent<{ path: string }>) => ctx.onSelectFile(event.detail.path)}
      @dir-expand=${(event: CustomEvent<{ path: string }>) => ctx.onExpandDir(event.detail.path)}
      @dir-collapse=${(event: CustomEvent<{ path: string }>) =>
        ctx.onCollapseDir(event.detail.path)}
      @file-hover=${(event: CustomEvent<{ path: string }>) => ctx.onHoverStart(event.detail.path)}
      @file-hover-end=${(event: CustomEvent<{ path: string }>) => ctx.onHoverEnd(event.detail.path)}
      @tree-action=${(event: CustomEvent<{ action: string; path: string }>) => {
        if (event.detail.action === 'copy-path') ctx.onCopyPath(event.detail.path);
      }}
    ></file-tree>
    ${ctx.truncated ? html`<p class="ws-scope">First 500 entries shown.</p>` : nothing}
  `;
}

export interface WorkspaceBodyContext {
  tab: 'files' | 'changes';
  sidebarCollapsed: boolean;
  navWidth: number;
  resizing: boolean;
  filterQuery: string;
  navContent: unknown;
  previewToolbar: unknown;
  previewContent: unknown;
  onFilterInput: (value: string) => void;
  onFilterClear: () => void;
  onResizeStart: (event: MouseEvent) => void;
  onResizeKeyDown: (event: KeyboardEvent) => void;
}

export function renderWorkspaceBody(ctx: WorkspaceBodyContext) {
  return html`<div class="body">
    <nav
      class="tree-pane ${ctx.sidebarCollapsed ? 'collapsed' : ''}"
      style="width: ${ctx.navWidth}px"
      aria-label=${ctx.tab === 'files' ? 'Workspace files' : 'Changed files'}
    >
      ${renderQuickFilterBar(ctx.filterQuery, ctx.onFilterInput, ctx.onFilterClear)}
      <div class="nav-scroll">${ctx.navContent}</div>
    </nav>
    <div
      class="split-handle ${ctx.resizing ? 'active' : ''} ${ctx.sidebarCollapsed
        ? 'collapsed'
        : ''}"
      role="separator"
      tabindex=${ctx.sidebarCollapsed ? -1 : 0}
      aria-orientation="vertical"
      aria-label="Resize workspace sidebar"
      aria-valuemin="150"
      aria-valuemax="460"
      aria-valuenow=${ctx.navWidth}
      @mousedown=${ctx.onResizeStart}
      @keydown=${ctx.onResizeKeyDown}
    ></div>
    <section class="viewer" aria-label="File preview">
      ${ctx.previewToolbar}${ctx.previewContent}
    </section>
  </div>`;
}

export interface PreviewToolbarContext {
  selected: string;
  display: 'source' | 'diff';
  line: number;
  markdownView: 'rendered' | 'raw';
  svgView: WorkspaceSvgView;
  sidebarCollapsed: boolean;
  copiedPath: boolean;
  isExternal?: boolean;
  externalSource?: NativeWorkspaceExternalSource;
  editorLabel?: string;
  canOpenEditor?: boolean;
  editorTargetTitle?: string;
  sourceContent?: string;
  sourceMediaKind?: 'image' | 'svg' | 'audio' | 'video';
  sourceMimeType?: string;
  sourceSizeBytes?: number;
  diffStat?: DiffStat;
  onToggleSidebar: () => void;
  onCopyPath: () => void;
  onOpenEditor?: () => void;
  onSelectDisplay: (display: 'source' | 'diff') => void;
  onSelectMarkdownView: (mode: 'rendered' | 'raw') => void;
  onSelectSvgView: (mode: WorkspaceSvgView) => void;
}

function formatPreviewSourceMeta(ctx: PreviewToolbarContext, isBinaryMedia: boolean): string {
  if (ctx.display !== 'source') return '';
  if (isBinaryMedia) {
    return [
      ctx.sourceMimeType,
      ctx.sourceSizeBytes !== undefined ? formatByteSize(ctx.sourceSizeBytes) : '',
    ]
      .filter(Boolean)
      .join(' · ');
  }
  if (ctx.sourceContent === undefined) return '';
  return `${countContentLines(ctx.sourceContent)}L · ${formatByteSize(utf8ByteLength(ctx.sourceContent))}`;
}

function renderPreviewModeToggles(ctx: PreviewToolbarContext, isBinaryMedia: boolean) {
  const showMarkdownToggle =
    ctx.display === 'source' && isMarkdownPath(ctx.selected) && !(ctx.line > 0);
  const showSvgToggle =
    ctx.display === 'source' &&
    (ctx.sourceMediaKind === 'svg' || isSvgPath(ctx.selected)) &&
    !(ctx.line > 0);
  const showDiffToggle = !isBinaryMedia && !ctx.isExternal;
  return html`
    ${showDiffToggle
      ? html`<div class="ws-segmented" role="group" aria-label="File view mode">
          <button
            aria-pressed=${ctx.display === 'source'}
            data-testid="workspace-source"
            @click=${() => ctx.onSelectDisplay('source')}
          >
            Source
          </button>
          <button
            aria-pressed=${ctx.display === 'diff'}
            data-testid="workspace-diff"
            @click=${() => ctx.onSelectDisplay('diff')}
          >
            Diff
          </button>
        </div>`
      : nothing}
    ${showMarkdownToggle
      ? html`<div class="ws-segmented" role="group" aria-label="Markdown view mode">
          <button
            aria-pressed=${ctx.markdownView === 'rendered'}
            data-testid="workspace-markdown-rendered"
            @click=${() => ctx.onSelectMarkdownView('rendered')}
          >
            Rendered
          </button>
          <button
            aria-pressed=${ctx.markdownView === 'raw'}
            data-testid="workspace-markdown-raw"
            @click=${() => ctx.onSelectMarkdownView('raw')}
          >
            Raw
          </button>
        </div>`
      : nothing}
    ${showSvgToggle
      ? html`<div class="ws-segmented" role="group" aria-label="SVG view mode">
          <button
            aria-pressed=${ctx.svgView === 'preview'}
            data-testid="workspace-svg-preview"
            @click=${() => ctx.onSelectSvgView('preview')}
          >
            Preview
          </button>
          <button
            aria-pressed=${ctx.svgView === 'source'}
            data-testid="workspace-svg-source"
            @click=${() => ctx.onSelectSvgView('source')}
          >
            Source
          </button>
        </div>`
      : nothing}
  `;
}

function renderExternalBadge(ctx: PreviewToolbarContext) {
  if (!ctx.isExternal && !ctx.externalSource) return nothing;
  const isSlot = ctx.externalSource?.kind === 'slot';
  const label = isSlot ? `Slot: ${ctx.externalSource!.label}` : 'External · read-only';
  const title = isSlot
    ? `Read-only preview from registered slot ${ctx.externalSource!.label}`
    : 'Read-only preview of external file outside this workspace';
  return html`<span
    class="preview-external-badge ${isSlot ? 'slot' : 'external'}"
    data-testid="workspace-external-badge"
    title=${title}
    >${label}</span
  >`;
}

export function renderPreviewToolbar(ctx: PreviewToolbarContext) {
  const { dir, base } = splitFilePath(ctx.selected);
  const isBinaryMedia =
    ctx.sourceMediaKind === 'image' ||
    ctx.sourceMediaKind === 'audio' ||
    ctx.sourceMediaKind === 'video' ||
    isBinaryMediaPath(ctx.selected);
  const sourceMeta = formatPreviewSourceMeta(ctx, isBinaryMedia);
  return html`<div class="preview-bar">
    <button
      class="ws-icon-btn"
      data-testid="workspace-toggle-sidebar"
      title=${ctx.sidebarCollapsed ? 'Show file tree' : 'Hide file tree'}
      aria-pressed=${!ctx.sidebarCollapsed}
      @click=${ctx.onToggleSidebar}
    >
      ${ctx.sidebarCollapsed ? '⇥' : '⇤'}
    </button>
    ${ctx.selected
      ? html`
          ${renderExternalBadge(ctx)}
          <span class="preview-path" title=${ctx.selected}>
            ${dir ? html`<span class="preview-dir">${dir}</span>` : nothing}<span
              class="preview-name"
              >${base}</span
            >${ctx.line > 0 ? html`<span class="preview-dir">:${ctx.line}</span>` : nothing}
          </span>
          ${sourceMeta ? html`<span class="preview-meta">${sourceMeta}</span>` : nothing}
          ${ctx.display === 'diff' &&
          ctx.diffStat &&
          (ctx.diffStat.additions > 0 || ctx.diffStat.deletions > 0)
            ? html`<span class="change-stats">
                ${ctx.diffStat.additions > 0
                  ? html`<span class="stat-add">+${ctx.diffStat.additions}</span>`
                  : nothing}
                ${ctx.diffStat.deletions > 0
                  ? html`<span class="stat-del">-${ctx.diffStat.deletions}</span>`
                  : nothing}
              </span>`
            : nothing}
          <div class="preview-actions">
            ${ctx.isExternal && ctx.canOpenEditor && ctx.onOpenEditor
              ? html`<button
                  class="ws-icon-btn"
                  data-testid="workspace-external-open-editor"
                  title=${ctx.editorTargetTitle ?? `Open ${ctx.selected} in editor`}
                  @click=${ctx.onOpenEditor}
                >
                  Open in ${ctx.editorLabel ?? 'Editor'}
                </button>`
              : nothing}
            <button
              class="ws-icon-btn ${ctx.copiedPath ? 'copied' : ''}"
              data-testid="workspace-copy-path"
              title=${ctx.isExternal ? 'Copy file path' : 'Copy relative file path'}
              @click=${ctx.onCopyPath}
            >
              ${ctx.copiedPath ? 'Copied' : 'Copy'}
            </button>
            ${renderPreviewModeToggles(ctx, isBinaryMedia)}
          </div>
        `
      : html`<span class="preview-meta">Preview</span>`}
  </div>`;
}
