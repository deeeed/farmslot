import { html, nothing, type TemplateResult } from 'lit';

import type { NativeWorkspaceDiffScope } from '@farmslot/protocol';

import { tintedPill } from '../../../styles/control-styles.js';
import type { SleekPickerOption } from '../../shared/sleek-picker-model.js';
import type { SleekSelectChangeDetail } from '../../shared/sleek-select.js';
import {
  buildChangeTree,
  type ChangeTreeItem,
  type ChangeTreeNode,
} from '../../workspace/change-tree-model.js';
import type { FileEntry } from '../../workspace/file-tree.js';

import {
  changeStatusColor,
  type DiffStat,
  type NativeGitStatus,
  normalizeGitStatus,
  splitFilePath,
} from './workspace-tree.js';

export type ChangesViewMode = 'tree' | 'flat';
export type ChangeStatusFilter = 'all' | 'modified' | 'untracked';

export interface ChangeRowItem extends ChangeTreeItem {
  status: string;
}

export function filterChangesByStatus<T extends { status: string }>(
  rows: readonly T[],
  filter: ChangeStatusFilter,
): T[] {
  if (filter === 'all') return [...rows];
  if (filter === 'untracked') {
    return rows.filter((row) => normalizeGitStatus(row.status) === '?');
  }
  return rows.filter((row) => normalizeGitStatus(row.status) !== '?');
}

export function enrichChangeRowStats(
  rows: readonly ChangeRowItem[],
  diffStatFor: (path: string) => DiffStat | undefined,
): ChangeRowItem[] {
  return rows.map((row) => {
    if (row.additions !== undefined || row.deletions !== undefined) return row;
    const cached = diffStatFor(row.path);
    return cached ? { ...row, additions: cached.additions, deletions: cached.deletions } : row;
  });
}

export interface ChangesToolbarContext {
  repository?: boolean;
  diffScope: NativeWorkspaceDiffScope;
  baseRef: string;
  availableBaseRefs: readonly string[];
  viewMode: ChangesViewMode;
  statusFilter: ChangeStatusFilter;
  allCollapsed: boolean;
  hasFolders: boolean;
  onSelectDiffScope: (scope: NativeWorkspaceDiffScope) => void;
  onSelectBaseRef: (ref: string) => void;
  onSelectViewMode: (mode: ChangesViewMode) => void;
  onSelectStatusFilter: (filter: ChangeStatusFilter) => void;
  onToggleCollapseAll: () => void;
}

export function renderChangesToolbar(ctx: ChangesToolbarContext) {
  if (ctx.repository === false) return nothing;
  const canBranchDiff = ctx.availableBaseRefs.length > 0 || Boolean(ctx.baseRef);
  const refs = ctx.availableBaseRefs.includes(ctx.baseRef)
    ? ctx.availableBaseRefs
    : ctx.baseRef
      ? [ctx.baseRef, ...ctx.availableBaseRefs]
      : ctx.availableBaseRefs;
  const activeBase = ctx.baseRef || refs[0] || '';
  const baseOptions: SleekPickerOption[] = refs.map((ref) => ({ value: ref, label: ref }));
  const branchTooltip = activeBase
    ? `Branch + working changes vs ${activeBase}`
    : 'Branch + working changes vs base ref';

  return html`<div class="changes-controls" data-testid="workspace-changes-controls">
    ${canBranchDiff
      ? html`<div class="changes-scope-row">
          <div class="ws-segmented" role="group" aria-label="Diff scope">
            <button
              type="button"
              aria-pressed=${ctx.diffScope === 'working-tree'}
              data-testid="workspace-scope-working"
              title="Uncommitted changes against HEAD"
              @click=${() => ctx.onSelectDiffScope('working-tree')}
            >
              Working tree
            </button>
            <button
              type="button"
              aria-pressed=${ctx.diffScope === 'branch'}
              data-testid="workspace-scope-branch"
              title=${branchTooltip}
              @click=${() => ctx.onSelectDiffScope('branch')}
            >
              Branch
            </button>
          </div>
          ${ctx.diffScope === 'branch' && refs.length > 0
            ? html`<sleek-select
                class="ws-base-ref-select"
                mode="popover"
                compact
                heading="Base ref"
                placeholder="Base ref…"
                data-testid="workspace-base-ref-select"
                aria-label="Base branch ref"
                title=${branchTooltip}
                .value=${activeBase}
                .options=${baseOptions}
                @sleek-select-change=${(event: CustomEvent<SleekSelectChangeDetail>) => {
                  const next = event.detail?.value;
                  if (next) ctx.onSelectBaseRef(next);
                }}
              ></sleek-select>`
            : nothing}
        </div>`
      : nothing}
    <div class="changes-filter-row">
      <div class="ws-segmented" role="group" aria-label="Change status filter">
        ${(
          [
            ['all', 'All'],
            ['modified', 'Modified'],
            ['untracked', 'Untracked'],
          ] as const
        ).map(
          ([value, label]) => html`
            <button
              type="button"
              aria-pressed=${ctx.statusFilter === value}
              data-testid=${`workspace-status-filter-${value}`}
              @click=${() => ctx.onSelectStatusFilter(value)}
            >
              ${label}
            </button>
          `,
        )}
      </div>
      <div class="changes-view-actions">
        <div class="ws-segmented" role="group" aria-label="Changes layout">
          <button
            type="button"
            aria-pressed=${ctx.viewMode === 'tree'}
            data-testid="workspace-changes-tree"
            title="Collapsible directory tree"
            @click=${() => ctx.onSelectViewMode('tree')}
          >
            Tree
          </button>
          <button
            type="button"
            aria-pressed=${ctx.viewMode === 'flat'}
            data-testid="workspace-changes-flat"
            title="Flat file list"
            @click=${() => ctx.onSelectViewMode('flat')}
          >
            Flat
          </button>
        </div>
        ${ctx.viewMode === 'tree' && ctx.hasFolders
          ? html`<button
              type="button"
              class="ws-icon-btn"
              data-testid="workspace-changes-toggle-collapse"
              title=${ctx.allCollapsed ? 'Expand all folders' : 'Collapse all folders'}
              @click=${ctx.onToggleCollapseAll}
            >
              ${ctx.allCollapsed ? 'Expand all' : 'Collapse all'}
            </button>`
          : nothing}
      </div>
    </div>
  </div>`;
}

export interface ChangesListRenderContext {
  hasChangesResult: boolean;
  loading?: boolean;
  rows: readonly ChangeRowItem[];
  treeNodes?: readonly ChangeTreeNode<ChangeRowItem>[];
  totalCount: number;
  hiddenCount: number;
  repository?: boolean;
  truncated?: boolean;
  selected: string;
  filterQuery: string;
  statusFilter: ChangeStatusFilter;
  viewMode: ChangesViewMode;
  diffScope: NativeWorkspaceDiffScope;
  baseRef?: string;
  collapsedDirs: ReadonlySet<string>;
  diffStatFor: (path: string) => DiffStat | undefined;
  onToggleDir: (dirPath: string) => void;
  onSelect: (path: string) => void;
  onHoverStart: (path: string) => void;
  onHoverEnd: (path: string) => void;
}

function renderDiffStats(stat?: DiffStat) {
  if (!stat || (stat.additions <= 0 && stat.deletions <= 0)) return nothing;
  return html`<span class="change-stats">
    ${stat.additions > 0 ? html`<span class="stat-add">+${stat.additions}</span>` : nothing}
    ${stat.deletions > 0 ? html`<span class="stat-del">-${stat.deletions}</span>` : nothing}
  </span>`;
}

function renderChangeFileRow(
  entry: ChangeRowItem,
  ctx: ChangesListRenderContext,
  depth: number,
  showDirSubtitle: boolean,
  resolvedStat?: DiffStat,
) {
  const status = normalizeGitStatus(entry.status);
  const color = changeStatusColor(status);
  const { dir, base } = splitFilePath(entry.path);
  const stat =
    resolvedStat ??
    (entry.additions !== undefined || entry.deletions !== undefined
      ? { additions: entry.additions ?? 0, deletions: entry.deletions ?? 0 }
      : ctx.diffStatFor(entry.path));
  const indent = depth > 0 ? depth * 12 + 6 : 6;
  return html`<button
    type="button"
    class="change-row ${ctx.selected === entry.path ? 'selected' : ''} ${status === 'D'
      ? 'deleted'
      : ''}"
    style="padding-left:${indent}px"
    data-path=${entry.path}
    data-status=${status}
    title=${entry.path}
    @click=${() => ctx.onSelect(entry.path)}
    @pointerenter=${() => ctx.onHoverStart(entry.path)}
    @pointerleave=${() => ctx.onHoverEnd(entry.path)}
  >
    <span class="change-status" style=${tintedPill(color)}>${status}</span>
    <span class="change-path">
      <span class="change-name">${base}</span>
      ${showDirSubtitle && dir ? html`<span class="change-dir">${dir}</span>` : nothing}
    </span>
    ${renderDiffStats(stat)}
  </button>`;
}

function renderTreeNodes(
  nodes: readonly ChangeTreeNode<ChangeRowItem>[],
  ctx: ChangesListRenderContext,
  depth: number,
): TemplateResult[] {
  return nodes.map((node) => {
    if (node.type === 'file') {
      const stat = node.hasStats
        ? { additions: node.additions, deletions: node.deletions }
        : undefined;
      return renderChangeFileRow(node.item, ctx, depth, false, stat);
    }
    const collapsed = ctx.collapsedDirs.has(node.path) && !ctx.filterQuery.trim();
    const indent = depth * 12 + 4;
    const stat =
      node.additions > 0 || node.deletions > 0
        ? { additions: node.additions, deletions: node.deletions }
        : undefined;
    const countTitle =
      node.directFileCount > 0 && node.directFileCount !== node.count
        ? `${node.count} changed files (${node.directFileCount} direct)`
        : `${node.count} changed ${node.count === 1 ? 'file' : 'files'}`;
    return html`
      <button
        type="button"
        class="change-dir-row"
        style="padding-left:${indent}px"
        data-testid="workspace-change-dir"
        data-dir-path=${node.path}
        aria-expanded=${!collapsed}
        title=${`${node.path} (${countTitle})`}
        @click=${() => ctx.onToggleDir(node.path)}
      >
        <span class="change-dir-chevron">${collapsed ? '▸' : '▾'}</span>
        <span class="change-dir-label">${node.name}</span>
        <span class="change-dir-count" title=${countTitle}>${node.count}</span>
        ${renderDiffStats(stat)}
      </button>
      ${collapsed ? nothing : renderTreeNodes(node.children, ctx, depth + 1)}
    `;
  });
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
          type="button"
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
      ? html`<button type="button" class="parent-dir-btn" @click=${ctx.onParentDir}>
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

export function renderChangesListContent(ctx: ChangesListRenderContext) {
  if (ctx.loading && ctx.rows.length === 0) {
    return html`<p class="empty">Loading changes…</p>`;
  }
  if (ctx.hasChangesResult && ctx.totalCount === 0) {
    const emptyText =
      ctx.repository === false
        ? 'Not a git repository: no file changes to show.'
        : ctx.diffScope === 'branch' && ctx.baseRef
          ? `No branch or working-tree changes against ${ctx.baseRef}.`
          : 'No uncommitted changes.';
    return html`<p class="empty">${emptyText}</p>`;
  }
  if (ctx.rows.length === 0) {
    let emptyText = 'Loading changes…';
    if (ctx.filterQuery.trim()) {
      emptyText = `No changes match “${ctx.filterQuery.trim()}”.`;
    } else if (ctx.statusFilter !== 'all') {
      emptyText = `No ${ctx.statusFilter} changes.`;
    } else if (ctx.hiddenCount > 0) {
      emptyText = 'Only test files changed (hidden).';
    }
    return html`<p class="empty">${emptyText}</p>`;
  }
  const tree =
    ctx.treeNodes ??
    buildChangeTree(enrichChangeRowStats(ctx.rows, ctx.diffStatFor), { compact: true });
  return html`
    <div class="changes-list">
      ${ctx.viewMode === 'flat'
        ? ctx.rows.map((entry) => renderChangeFileRow(entry, ctx, 0, true))
        : renderTreeNodes(tree, ctx, 0)}
    </div>
    ${ctx.truncated ? html`<p class="ws-scope">First 500 changes shown.</p>` : nothing}
  `;
}
