import { html, nothing } from 'lit';

import type { NativeWorkspaceExternalSource } from '@farmslot/protocol';

import { type EditorId, EDITORS, getEditorOption } from '../../../utils/editor-links.js';
import { renderPreviewFullscreenButton } from '../../shared/preview-fullscreen-frame.js';
import type { SleekPickerOption } from '../../shared/sleek-picker-model.js';
import type { SleekSelectChangeDetail } from '../../shared/sleek-select.js';
import { isTabularPath } from '../../shared/workspace-file-preview.js';
import { renderWorkspaceCwdBadge } from '../native-session-cwd-chip.js';

import { renderQuickFilterBar } from './workspace-changes-nav.js';
import {
  renderWorkspaceExpandToggle,
  renderWorkspaceSidebarToggle,
  type WorkspaceExpandControl,
} from './workspace-chrome-controls.js';
import type { WorkspaceTab } from './workspace-effects.js';
import { isBinaryMediaPath, isSvgPath, type WorkspaceSvgView } from './workspace-media.js';
import {
  countContentLines,
  type DiffStat,
  formatByteSize,
  isMarkdownPath,
  splitFilePath,
  utf8ByteLength,
} from './workspace-tree.js';

export type WorkspaceDiffLayout = 'unified' | 'split';
export type WorkspaceCsvView = 'table' | 'raw';

export interface WorkspaceHeaderContext {
  tab: WorkspaceTab;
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
  expandControl?: WorkspaceExpandControl;
  onSwitchTab: (tab: WorkspaceTab) => void;
  onRetry: () => void;
  onRefresh: () => void;
  onOpenEditor: () => void;
  onSelectEditor: (id: EditorId) => void;
}

export function renderWorkspaceHeader(ctx: WorkspaceHeaderContext) {
  const activeEditor = getEditorOption(ctx.editor);
  const editorOptions: SleekPickerOption[] = EDITORS.map((option) => ({
    value: option.id,
    label: option.label,
    subtitle: ctx.isRemoteHost ? 'SSH remote' : undefined,
  }));
  return html`<header class="ws-header" data-testid="workspace-header">
    <span class="ws-title">Workspace</span>
    ${renderWorkspaceCwdBadge({
      sessionCwd: ctx.sessionCwd,
      copied: ctx.copiedCwd,
      onCopy: ctx.onCopyCwd,
    })}
    <div class="ws-tablist" role="tablist" aria-label="Workspace views">
      <button
        type="button"
        role="tab"
        aria-selected=${ctx.tab === 'changes'}
        @click=${() => ctx.onSwitchTab('changes')}
      >
        Changes${ctx.changeCount > 0
          ? html`<span class="ws-count-badge">${ctx.changeCount}</span>`
          : nothing}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected=${ctx.tab === 'files'}
        @click=${() => ctx.onSwitchTab('files')}
      >
        Files
      </button>
      <button
        type="button"
        role="tab"
        data-testid="workspace-terminal-tab"
        aria-selected=${ctx.tab === 'terminal'}
        @click=${() => ctx.onSwitchTab('terminal')}
      >
        Terminal
      </button>
    </div>
    ${ctx.hasReadError
      ? html`<button type="button" data-testid="workspace-retry" @click=${ctx.onRetry}>
          Retry
        </button>`
      : nothing}
    ${ctx.testFilterControls}
    <div class="ws-header-right">
      ${renderWorkspaceExpandToggle(ctx.expandControl)}
      <button
        type="button"
        class="ws-icon-btn"
        data-testid="workspace-refresh"
        title="Refresh workspace"
        @click=${ctx.onRefresh}
      >
        ↻
      </button>
      ${ctx.canOpenEditor
        ? html`
            <div class="ws-editor-split" data-testid="workspace-editor-split">
              <button
                type="button"
                class="ws-editor-open"
                data-testid="workspace-open-editor"
                title=${ctx.editorTargetTitle}
                @click=${ctx.onOpenEditor}
              >
                Open in ${activeEditor.label}
              </button>
              <sleek-select
                class="ws-editor-select"
                mode="popover"
                compact
                heading="Preferred editor"
                data-testid="workspace-editor-select"
                aria-label="Select editor"
                .value=${ctx.editor}
                .options=${editorOptions}
                @sleek-select-change=${(event: CustomEvent<SleekSelectChangeDetail>) => {
                  const next = event.detail?.value;
                  if (next === 'cursor' || next === 'vscode') ctx.onSelectEditor(next);
                }}
              ></sleek-select>
            </div>
          `
        : nothing}
    </div>
  </header>`;
}

export interface PreviewToolbarContext {
  selected: string;
  display: 'source' | 'diff';
  diffLayout: WorkspaceDiffLayout;
  line: number;
  markdownView: 'rendered' | 'raw';
  svgView: WorkspaceSvgView;
  csvView: WorkspaceCsvView;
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
  changeStepIndex: number;
  changeStepTotal: number;
  onToggleSidebar: () => void;
  onCopyPath: () => void;
  onOpenEditor?: () => void;
  onSelectBreadcrumbDir: (dirPath: string) => void;
  onStepChange: (delta: -1 | 1) => void;
  onSelectDisplay: (display: 'source' | 'diff') => void;
  onSelectDiffLayout: (layout: WorkspaceDiffLayout) => void;
  onSelectMarkdownView: (mode: 'rendered' | 'raw') => void;
  onSelectSvgView: (mode: WorkspaceSvgView) => void;
  onSelectCsvView: (mode: WorkspaceCsvView) => void;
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

function renderBreadcrumbs(ctx: PreviewToolbarContext) {
  if (ctx.isExternal) {
    const { dir, base } = splitFilePath(ctx.selected);
    return html`<span class="preview-path" title=${ctx.selected}>
      ${dir ? html`<span class="preview-dir">${dir}</span>` : nothing}<span class="preview-name"
        >${base}</span
      >${ctx.line > 0 ? html`<span class="preview-dir">:${ctx.line}</span>` : nothing}
    </span>`;
  }
  const segments = ctx.selected.split('/').filter(Boolean);
  const dirs = segments.slice(0, -1);
  const base = segments.at(-1) ?? ctx.selected;
  return html`<nav
    class="preview-breadcrumbs"
    aria-label="File path"
    data-testid="workspace-breadcrumbs"
    title=${ctx.selected}
  >
    ${dirs.map((segment, index) => {
      const dirPath = dirs.slice(0, index + 1).join('/');
      return html`<button
          type="button"
          class="ws-crumb-btn"
          data-testid="workspace-breadcrumb-dir"
          data-dir-path=${dirPath}
          title=${`Browse ${dirPath}`}
          @click=${() => ctx.onSelectBreadcrumbDir(dirPath)}
        >
          ${segment}</button
        ><span class="ws-crumb-sep">/</span>`;
    })}<span class="preview-name">${base}</span>${ctx.line > 0
      ? html`<span class="preview-dir">:${ctx.line}</span>`
      : nothing}
  </nav>`;
}

function renderChangeStepping(ctx: PreviewToolbarContext) {
  if (ctx.changeStepTotal <= 0) return nothing;
  const hasCurrent = ctx.changeStepIndex >= 0;
  const prevDisabled = hasCurrent ? ctx.changeStepIndex <= 0 : false;
  const nextDisabled = hasCurrent ? ctx.changeStepIndex >= ctx.changeStepTotal - 1 : false;
  const position = hasCurrent
    ? `${ctx.changeStepIndex + 1} / ${ctx.changeStepTotal}`
    : `- / ${ctx.changeStepTotal}`;
  return html`<div
    class="ws-change-stepper"
    role="group"
    aria-label="Step changed files"
    data-testid="workspace-change-stepper"
  >
    <button
      type="button"
      class="ws-icon-btn"
      data-testid="workspace-prev-change"
      title="Previous changed file"
      ?disabled=${prevDisabled}
      @click=${() => ctx.onStepChange(-1)}
    >
      ↑
    </button>
    <span class="ws-step-pos" data-testid="workspace-change-position">${position}</span>
    <button
      type="button"
      class="ws-icon-btn"
      data-testid="workspace-next-change"
      title="Next changed file"
      ?disabled=${nextDisabled}
      @click=${() => ctx.onStepChange(1)}
    >
      ↓
    </button>
  </div>`;
}

function renderPreviewModeToggles(ctx: PreviewToolbarContext, isBinaryMedia: boolean) {
  const showMarkdown = ctx.display === 'source' && isMarkdownPath(ctx.selected) && !(ctx.line > 0);
  const showSvg =
    ctx.display === 'source' &&
    (ctx.sourceMediaKind === 'svg' || isSvgPath(ctx.selected)) &&
    !(ctx.line > 0);
  const showCsv = ctx.display === 'source' && isTabularPath(ctx.selected) && !(ctx.line > 0);
  const showDiff = !isBinaryMedia && !ctx.isExternal;
  return html`
    ${showDiff
      ? html`<div class="ws-segmented" role="group" aria-label="File view mode">
          <button
            type="button"
            aria-pressed=${ctx.display === 'source'}
            data-testid="workspace-source"
            @click=${() => ctx.onSelectDisplay('source')}
          >
            Source
          </button>
          <button
            type="button"
            aria-pressed=${ctx.display === 'diff'}
            data-testid="workspace-diff"
            @click=${() => ctx.onSelectDisplay('diff')}
          >
            Diff
          </button>
        </div>`
      : nothing}
    ${showDiff && ctx.display === 'diff'
      ? html`<div class="ws-segmented" role="group" aria-label="Diff layout">
          <button
            type="button"
            aria-pressed=${ctx.diffLayout === 'unified'}
            data-testid="workspace-diff-unified"
            @click=${() => ctx.onSelectDiffLayout('unified')}
          >
            Unified
          </button>
          <button
            type="button"
            aria-pressed=${ctx.diffLayout === 'split'}
            data-testid="workspace-diff-split"
            @click=${() => ctx.onSelectDiffLayout('split')}
          >
            Split
          </button>
        </div>`
      : nothing}
    ${showCsv
      ? html`<div class="ws-segmented" role="group" aria-label="Table view mode">
          <button
            type="button"
            aria-pressed=${ctx.csvView === 'table'}
            data-testid="workspace-csv-table-mode"
            @click=${() => ctx.onSelectCsvView('table')}
          >
            Table
          </button>
          <button
            type="button"
            aria-pressed=${ctx.csvView === 'raw'}
            data-testid="workspace-csv-raw-mode"
            @click=${() => ctx.onSelectCsvView('raw')}
          >
            Raw
          </button>
        </div>`
      : nothing}
    ${showMarkdown
      ? html`<div class="ws-segmented" role="group" aria-label="Markdown view mode">
          <button
            type="button"
            aria-pressed=${ctx.markdownView === 'rendered'}
            data-testid="workspace-markdown-rendered"
            @click=${() => ctx.onSelectMarkdownView('rendered')}
          >
            Rendered
          </button>
          <button
            type="button"
            aria-pressed=${ctx.markdownView === 'raw'}
            data-testid="workspace-markdown-raw"
            @click=${() => ctx.onSelectMarkdownView('raw')}
          >
            Raw
          </button>
        </div>`
      : nothing}
    ${showSvg
      ? html`<div class="ws-segmented" role="group" aria-label="SVG view mode">
          <button
            type="button"
            aria-pressed=${ctx.svgView === 'preview'}
            data-testid="workspace-svg-preview"
            @click=${() => ctx.onSelectSvgView('preview')}
          >
            Preview
          </button>
          <button
            type="button"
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

export function renderPreviewToolbar(ctx: PreviewToolbarContext) {
  if (!ctx.selected) {
    return html`<div class="preview-bar">
      ${renderWorkspaceSidebarToggle(ctx.sidebarCollapsed, ctx.onToggleSidebar)}
      <span class="preview-meta">No file selected</span>
      <span class="preview-actions">${renderChangeStepping(ctx)}</span>
    </div>`;
  }
  const isBinaryMedia =
    ctx.sourceMediaKind === 'image' ||
    ctx.sourceMediaKind === 'audio' ||
    ctx.sourceMediaKind === 'video' ||
    isBinaryMediaPath(ctx.selected);
  const metaText = formatPreviewSourceMeta(ctx, isBinaryMedia);
  const extBadgeLabel = ctx.externalSource
    ? ctx.externalSource.kind === 'slot'
      ? `Slot: ${ctx.externalSource.label} · read-only`
      : 'External · read-only'
    : ctx.isExternal
      ? 'External · read-only'
      : '';
  return html`<div class="preview-bar">
    ${renderWorkspaceSidebarToggle(ctx.sidebarCollapsed, ctx.onToggleSidebar)}
    ${extBadgeLabel
      ? html`<span
          class="preview-external-badge ${ctx.externalSource?.kind === 'slot'
            ? 'slot'
            : 'external'}"
          data-testid="workspace-external-badge"
          >${extBadgeLabel}</span
        >`
      : nothing}
    ${renderBreadcrumbs(ctx)}
    <button
      type="button"
      class="ws-icon-btn"
      data-testid="workspace-copy-path"
      title=${ctx.copiedPath ? 'Copied path' : 'Copy file path'}
      @click=${ctx.onCopyPath}
    >
      ${ctx.copiedPath ? '✓' : '⧉'}
    </button>
    ${ctx.isExternal && ctx.canOpenEditor && ctx.onOpenEditor
      ? html`<button
          type="button"
          class="ws-icon-btn"
          data-testid="workspace-external-open-editor"
          title=${ctx.editorTargetTitle ?? `Open in ${ctx.editorLabel ?? 'editor'}`}
          @click=${ctx.onOpenEditor}
        >
          ↗
        </button>`
      : nothing}
    ${metaText ? html`<span class="preview-meta">${metaText}</span>` : nothing}
    ${ctx.display === 'diff' && ctx.diffStat
      ? html`<span class="preview-meta">
          <span class="stat-add">+${ctx.diffStat.additions}</span>
          <span class="stat-del">-${ctx.diffStat.deletions}</span>
        </span>`
      : nothing}
    <span class="preview-actions">
      ${renderChangeStepping(ctx)}${renderPreviewModeToggles(ctx, isBinaryMedia)}
      ${renderPreviewFullscreenButton({ testId: 'workspace-preview-fullscreen' })}
    </span>
  </div>`;
}

export interface WorkspaceBodyContext {
  tab: WorkspaceTab;
  sidebarCollapsed: boolean;
  navWidth: number;
  resizing: boolean;
  filterQuery: string;
  changesToolbar?: unknown;
  navContent: unknown;
  openTabsStrip?: unknown;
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
      ${ctx.changesToolbar ?? nothing}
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
      ${ctx.openTabsStrip ?? nothing}<preview-fullscreen-frame label="Workspace preview"
        >${ctx.previewToolbar}${ctx.previewContent}</preview-fullscreen-frame
      >
    </section>
  </div>`;
}
