import { html, nothing } from 'lit';

import type { NativeWorkspaceExternalSource } from '@farmslot/protocol';

import { isBinaryMediaPath, isSvgPath, type WorkspaceSvgView } from './workspace-media.js';
import {
  countContentLines,
  type DiffStat,
  formatByteSize,
  isMarkdownPath,
  isTabularFilePath,
  splitFilePath,
  utf8ByteLength,
} from './workspace-tree.js';

export type WorkspaceDiffLayout = 'unified' | 'split';
export type WorkspaceCsvView = 'table' | 'raw';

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
  const showMarkdownToggle =
    ctx.display === 'source' && isMarkdownPath(ctx.selected) && !(ctx.line > 0);
  const showSvgToggle =
    ctx.display === 'source' &&
    (ctx.sourceMediaKind === 'svg' || isSvgPath(ctx.selected)) &&
    !(ctx.line > 0);
  const showCsvToggle =
    ctx.display === 'source' && isTabularFilePath(ctx.selected) && !(ctx.line > 0);
  const showDiffToggle = !isBinaryMedia && !ctx.isExternal;
  const showDiffLayoutToggle = showDiffToggle && ctx.display === 'diff';
  return html`
    ${showDiffToggle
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
    ${showDiffLayoutToggle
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
    ${showCsvToggle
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
    ${showMarkdownToggle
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
    ${showSvgToggle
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
  const isBinaryMedia =
    ctx.sourceMediaKind === 'image' ||
    ctx.sourceMediaKind === 'audio' ||
    ctx.sourceMediaKind === 'video' ||
    isBinaryMediaPath(ctx.selected);
  const sourceMeta = formatPreviewSourceMeta(ctx, isBinaryMedia);
  return html`<div class="preview-bar" data-testid="workspace-preview-bar">
    <button
      type="button"
      class="ws-icon-btn"
      data-testid="workspace-toggle-sidebar"
      title=${ctx.sidebarCollapsed ? 'Show file tree' : 'Hide file tree'}
      aria-expanded=${!ctx.sidebarCollapsed}
      aria-pressed=${!ctx.sidebarCollapsed}
      @click=${ctx.onToggleSidebar}
    >
      ${ctx.sidebarCollapsed ? '⇥' : '⇤'}
    </button>
    ${ctx.selected
      ? html`
          ${renderExternalBadge(ctx)} ${renderBreadcrumbs(ctx)}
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
            ${renderChangeStepping(ctx)}
            ${ctx.isExternal && ctx.canOpenEditor && ctx.onOpenEditor
              ? html`<button
                  type="button"
                  class="ws-icon-btn"
                  data-testid="workspace-external-open-editor"
                  title=${ctx.editorTargetTitle ?? `Open ${ctx.selected} in editor`}
                  @click=${ctx.onOpenEditor}
                >
                  Open in ${ctx.editorLabel ?? 'Editor'}
                </button>`
              : nothing}
            <button
              type="button"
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
      : html`<span class="preview-meta">Preview</span>
          <div class="preview-actions">${renderChangeStepping(ctx)}</div>`}
  </div>`;
}
