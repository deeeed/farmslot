import { html, nothing } from 'lit';

import { type EditorId, EDITORS, getEditorOption } from '../../../utils/editor-links.js';
import type { FileEntry } from '../../workspace/file-tree.js';
import { renderWorkspaceCwdBadge } from '../native-session-cwd-chip.js';

import type { NativeGitStatus } from './workspace-tree.js';

export interface WorkspaceHeaderContext {
  tab: 'files' | 'changes';
  changeCount: number;
  hasReadError: boolean;
  canOpenEditor: boolean;
  isRemoteHost: boolean;
  editor: EditorId;
  editorMenuOpen: boolean;
  editorTargetTitle: string;
  sessionCwd?: string;
  copiedCwd?: boolean;
  onCopyCwd?: () => void;
  testFilterControls: unknown;
  onSwitchTab: (tab: 'files' | 'changes') => void;
  onRetry: () => void;
  onRefresh: () => void;
  onOpenEditor: () => void;
  onToggleEditorMenu: () => void;
  onSelectEditor: (id: EditorId) => void;
}

export function renderWorkspaceHeader(ctx: WorkspaceHeaderContext) {
  const activeEditor = getEditorOption(ctx.editor);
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
    </div>
    ${ctx.hasReadError
      ? html`<button type="button" data-testid="workspace-retry" @click=${ctx.onRetry}>
          Retry
        </button>`
      : nothing}
    ${ctx.testFilterControls}
    <div class="ws-header-right">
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
              <button
                type="button"
                class="ws-editor-split-toggle"
                data-testid="workspace-editor-menu-toggle"
                aria-label="Select editor"
                aria-haspopup="menu"
                aria-expanded=${ctx.editorMenuOpen}
                title="Switch editor target"
                @click=${(event: MouseEvent) => {
                  event.stopPropagation();
                  ctx.onToggleEditorMenu();
                }}
              >
                ▾
              </button>
              ${ctx.editorMenuOpen
                ? html`<div
                    class="ws-editor-menu"
                    role="menu"
                    aria-label="Preferred editor"
                    data-testid="workspace-editor-menu"
                    @click=${(event: MouseEvent) => event.stopPropagation()}
                  >
                    ${EDITORS.map(
                      (option) => html`
                        <button
                          type="button"
                          role="menuitemradio"
                          class="ws-editor-menu-item ${ctx.editor === option.id ? 'active' : ''}"
                          data-testid=${`workspace-editor-${option.id}`}
                          aria-checked=${ctx.editor === option.id}
                          @click=${() => ctx.onSelectEditor(option.id)}
                        >
                          <span>${option.label}${ctx.isRemoteHost ? ' (SSH)' : ''}</span>
                          ${ctx.editor === option.id ? html`<span>✓</span>` : nothing}
                        </button>
                      `,
                    )}
                  </div>`
                : nothing}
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

export interface WorkspaceBodyContext {
  tab: 'files' | 'changes';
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
      ${ctx.openTabsStrip ?? nothing}${ctx.previewToolbar}${ctx.previewContent}
    </section>
  </div>`;
}
