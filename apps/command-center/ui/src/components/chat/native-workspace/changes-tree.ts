import { html, nothing, type TemplateResult } from 'lit';

import type { NativeWorkspaceDiffScope } from '@farmslot/protocol';

import {
  changeStatusColor,
  type DiffStat,
  normalizeGitStatus,
  splitFilePath,
} from './workspace-tree.js';

export type ChangesViewMode = 'tree' | 'flat';
export type ChangeStatusFilter = 'all' | 'modified' | 'untracked';

export interface ChangeRowItem {
  path: string;
  status: string;
}

export interface CompactChangeFileNode {
  kind: 'file';
  name: string;
  path: string;
  status: string;
  stat?: DiffStat;
}

export interface CompactChangeDirNode {
  kind: 'dir';
  name: string;
  path: string;
  fileCount: number;
  directFileCount: number;
  additions: number;
  deletions: number;
  children: CompactChangeNode[];
}

export type CompactChangeNode = CompactChangeDirNode | CompactChangeFileNode;

const COLLAPSED_STORAGE_PREFIX = 'farmslot:ws:collapsed-change-dirs:';
const memoryCollapsedStore = new Map<string, string[]>();

export function readCollapsedChangeDirs(scopeKey: string): Set<string> {
  if (!scopeKey) return new Set();
  try {
    if (typeof sessionStorage !== 'undefined') {
      const raw = sessionStorage.getItem(`${COLLAPSED_STORAGE_PREFIX}${scopeKey}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return new Set(parsed.filter((item): item is string => typeof item === 'string'));
        }
      }
    }
  } catch (error) {
    // Storage access can fail in restricted browser contexts; fall back to in-memory map.
    console.debug('[native-workspace] sessionStorage read unavailable:', (error as Error).message);
    return new Set(memoryCollapsedStore.get(scopeKey) ?? []);
  }
  return new Set(memoryCollapsedStore.get(scopeKey) ?? []);
}

export function writeCollapsedChangeDirs(scopeKey: string, collapsed: ReadonlySet<string>): void {
  if (!scopeKey) return;
  const serialized = [...collapsed];
  memoryCollapsedStore.set(scopeKey, serialized);
  try {
    if (typeof sessionStorage !== 'undefined') {
      if (serialized.length === 0) {
        sessionStorage.removeItem(`${COLLAPSED_STORAGE_PREFIX}${scopeKey}`);
      } else {
        sessionStorage.setItem(
          `${COLLAPSED_STORAGE_PREFIX}${scopeKey}`,
          JSON.stringify(serialized),
        );
      }
    }
  } catch (error) {
    // In-memory store retains collapsed state when sessionStorage is unavailable.
    console.debug('[native-workspace] sessionStorage write unavailable:', (error as Error).message);
  }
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

interface MutableDir {
  name: string;
  path: string;
  dirs: Map<string, MutableDir>;
  files: CompactChangeFileNode[];
}

function finalizeDirNode(dir: MutableDir): CompactChangeDirNode {
  let current = dir;
  let compactedName = dir.name;
  let compactedPath = dir.path;
  while (current.files.length === 0 && current.dirs.size === 1) {
    const onlyChild = current.dirs.values().next().value;
    if (!onlyChild) break;
    compactedName = `${compactedName}/${onlyChild.name}`;
    compactedPath = onlyChild.path;
    current = onlyChild;
  }
  const childDirs = [...current.dirs.values()]
    .map(finalizeDirNode)
    .sort((a, b) => a.name.localeCompare(b.name));
  const childFiles = [...current.files].sort((a, b) => a.name.localeCompare(b.name));
  let fileCount = childFiles.length;
  let additions = 0;
  let deletions = 0;
  for (const file of childFiles) {
    if (file.stat) {
      additions += file.stat.additions;
      deletions += file.stat.deletions;
    }
  }
  for (const sub of childDirs) {
    fileCount += sub.fileCount;
    additions += sub.additions;
    deletions += sub.deletions;
  }
  return {
    kind: 'dir',
    name: compactedName,
    path: compactedPath,
    fileCount,
    directFileCount: childFiles.length,
    additions,
    deletions,
    children: [...childDirs, ...childFiles],
  };
}

/**
 * Builds a deterministic, single-child-compacted directory tree from changed files with rolled-up
 * `+add / -del` diff stats and file count badges per directory.
 */
export function buildCompactChangesTree(
  rows: readonly ChangeRowItem[],
  diffStatFor: (path: string) => DiffStat | undefined,
): CompactChangeNode[] {
  const root: MutableDir = { name: '', path: '', dirs: new Map(), files: [] };
  for (const row of rows) {
    const segments = row.path.split('/').filter(Boolean);
    if (segments.length === 0) continue;
    let cursor = root;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i];
      const dirPath = cursor.path ? `${cursor.path}/${seg}` : seg;
      let next = cursor.dirs.get(seg);
      if (!next) {
        next = { name: seg, path: dirPath, dirs: new Map(), files: [] };
        cursor.dirs.set(seg, next);
      }
      cursor = next;
    }
    const name = segments[segments.length - 1];
    cursor.files.push({
      kind: 'file',
      name,
      path: row.path,
      status: row.status,
      stat: diffStatFor(row.path),
    });
  }
  const topDirs = [...root.dirs.values()]
    .map(finalizeDirNode)
    .sort((a, b) => a.name.localeCompare(b.name));
  const topFiles = [...root.files].sort((a, b) => a.name.localeCompare(b.name));
  return [...topDirs, ...topFiles];
}

export function collectCompactFolderPaths(nodes: readonly CompactChangeNode[]): string[] {
  const paths: string[] = [];
  const walk = (list: readonly CompactChangeNode[]) => {
    for (const node of list) {
      if (node.kind === 'dir') {
        paths.push(node.path);
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return paths;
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
  onSelectBaseRef: (baseRef: string) => void;
  onSelectViewMode: (mode: ChangesViewMode) => void;
  onSelectStatusFilter: (filter: ChangeStatusFilter) => void;
  onToggleCollapseAll: () => void;
}

export function renderChangesToolbar(ctx: ChangesToolbarContext): TemplateResult {
  const hasBranchRefs = ctx.repository !== false && ctx.availableBaseRefs.length > 0;
  const effectiveBase = ctx.baseRef || ctx.availableBaseRefs[0] || '';
  const branchTooltip = effectiveBase
    ? `Branch + working changes vs ${effectiveBase}`
    : 'Compare branch + working changes against base ref';
  return html`<div class="changes-controls" data-testid="workspace-changes-controls">
    ${ctx.repository !== false
      ? html`<div class="changes-scope-row">
          <div class="ws-segmented" role="group" aria-label="Diff scope">
            <button
              type="button"
              data-testid="workspace-scope-working-tree"
              aria-pressed=${ctx.diffScope === 'working-tree'}
              title="Uncommitted working tree changes vs HEAD"
              @click=${() => ctx.onSelectDiffScope('working-tree')}
            >
              Working tree
            </button>
            <button
              type="button"
              data-testid="workspace-scope-branch"
              aria-pressed=${ctx.diffScope === 'branch'}
              ?disabled=${!hasBranchRefs}
              title=${hasBranchRefs ? branchTooltip : 'No base ref detected in this repository'}
              @click=${() => ctx.onSelectDiffScope('branch')}
            >
              Branch
            </button>
          </div>
          ${ctx.diffScope === 'branch' && hasBranchRefs
            ? html`<select
                class="ws-base-ref-select"
                data-testid="workspace-base-ref-select"
                aria-label="Base branch ref"
                title=${branchTooltip}
                .value=${effectiveBase}
                @change=${(event: Event) =>
                  ctx.onSelectBaseRef((event.target as HTMLSelectElement).value)}
              >
                ${ctx.availableBaseRefs.map(
                  (ref) =>
                    html`<option value=${ref} ?selected=${ref === effectiveBase}>${ref}</option>`,
                )}
              </select>`
            : nothing}
        </div>`
      : nothing}
    <div class="changes-filter-row">
      <div class="ws-segmented" role="group" aria-label="Status filter">
        ${(['all', 'modified', 'untracked'] as const).map(
          (filter) => html`
            <button
              type="button"
              data-testid=${`workspace-status-filter-${filter}`}
              aria-pressed=${ctx.statusFilter === filter}
              @click=${() => ctx.onSelectStatusFilter(filter)}
            >
              ${filter === 'all' ? 'All' : filter === 'modified' ? 'Modified' : 'Untracked'}
            </button>
          `,
        )}
      </div>
      <div class="changes-view-actions">
        <div class="ws-segmented" role="group" aria-label="Changes layout">
          <button
            type="button"
            data-testid="workspace-changes-mode-tree"
            aria-pressed=${ctx.viewMode === 'tree'}
            @click=${() => ctx.onSelectViewMode('tree')}
          >
            Tree
          </button>
          <button
            type="button"
            data-testid="workspace-changes-mode-flat"
            aria-pressed=${ctx.viewMode === 'flat'}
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
  rows: readonly ChangeRowItem[];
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
) {
  const status = normalizeGitStatus(entry.status);
  const color = changeStatusColor(status);
  const { dir, base } = splitFilePath(entry.path);
  const stat = ctx.diffStatFor(entry.path);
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
    <span class="change-status" style="color:${color}; background:${color}22">${status}</span>
    <span class="change-path">
      <span class="change-name">${base}</span>
      ${showDirSubtitle && dir ? html`<span class="change-dir">${dir}</span>` : nothing}
    </span>
    ${renderDiffStats(stat)}
  </button>`;
}

function renderTreeNodes(
  nodes: readonly CompactChangeNode[],
  ctx: ChangesListRenderContext,
  depth: number,
): TemplateResult[] {
  return nodes.map((node) => {
    if (node.kind === 'file') {
      return renderChangeFileRow(node, ctx, depth, false);
    }
    const collapsed = ctx.collapsedDirs.has(node.path) && !ctx.filterQuery.trim();
    const indent = depth * 12 + 4;
    const stat =
      node.additions > 0 || node.deletions > 0
        ? { additions: node.additions, deletions: node.deletions }
        : undefined;
    const countTitle =
      node.directFileCount > 0 && node.directFileCount !== node.fileCount
        ? `${node.fileCount} changed files (${node.directFileCount} direct)`
        : `${node.fileCount} changed ${node.fileCount === 1 ? 'file' : 'files'}`;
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
        <span class="change-dir-count" title=${countTitle}>${node.fileCount}</span>
        ${renderDiffStats(stat)}
      </button>
      ${collapsed ? nothing : renderTreeNodes(node.children, ctx, depth + 1)}
    `;
  });
}

export function renderChangesListContent(ctx: ChangesListRenderContext) {
  if (ctx.hasChangesResult && ctx.totalCount === 0) {
    const emptyText =
      ctx.repository === false
        ? 'Not a git repository: no file changes to show.'
        : ctx.diffScope === 'branch' && ctx.baseRef
          ? `No branch or working changes against ${ctx.baseRef}.`
          : 'No workspace changes.';
    return html`<p class="empty">${emptyText}</p>`;
  }
  if (!ctx.hasChangesResult && ctx.rows.length === 0) {
    return nothing;
  }
  if (
    ctx.hiddenCount > 0 &&
    ctx.rows.length === 0 &&
    !ctx.filterQuery.trim() &&
    ctx.statusFilter === 'all'
  ) {
    return html`<p class="empty">Only test files changed (hidden).</p>`;
  }
  if (ctx.rows.length === 0) {
    return html`<p class="empty">No matching changed files.</p>`;
  }
  const body =
    ctx.viewMode === 'flat'
      ? ctx.rows.map((entry) => renderChangeFileRow(entry, ctx, 0, true))
      : renderTreeNodes(buildCompactChangesTree(ctx.rows, ctx.diffStatFor), ctx, 0);
  return html`${body}
  ${ctx.truncated
    ? html`<p class="ws-scope">
        First ${ctx.totalCount} changed files shown. Use Files to inspect other paths.
      </p>`
    : nothing}`;
}
