import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { viewListField } from '@farmslot/protocol';

import { gitStatusColor as sharedGitStatusColor } from '../../styles/git-status.js';
import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { browserViewState, viewBinding, ViewStateBindings } from '../../utils/view-state.js';
import { AVAILABLE_AFTER_REFRESH } from '../shared/read-notice-delay.js';

export interface FileEntry {
  name: string;
  type: 'file' | 'directory';
  path: string;
  size?: number;
  ignored?: boolean;
  children?: FileEntry[];
}

type GitChangeStatus = 'M' | 'A' | 'D' | '?' | 'R';

const gitStatusColor = sharedGitStatusColor;
const TREE_OPEN_FIELD = viewListField('treeOpen');

function fileIconColor(name: string): string {
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  if (ext === 'ts' || ext === 'tsx' || ext === 'mts' || ext === 'cts') return '#60a5fa';
  if (ext === 'js' || ext === 'jsx' || ext === 'mjs' || ext === 'cjs') return '#facc15';
  if (ext === 'json' || ext === 'yaml' || ext === 'yml' || ext === 'toml') return '#c084fc';
  if (ext === 'md' || ext === 'mdx') return '#38bdf8';
  if (ext === 'css' || ext === 'scss') return '#f472b6';
  if (ext === 'sh' || ext === 'bash' || ext === 'zsh') return '#4ade80';
  return '#7a8299';
}

function renderEntryIcon(isDir: boolean, expanded: boolean, name: string) {
  if (isDir) {
    return html`<svg
      class="entry-icon dir-icon"
      viewBox="0 0 16 16"
      width="13"
      height="13"
      aria-hidden="true"
    >
      ${expanded
        ? html`<path
            fill="currentColor"
            d="M1.5 3.5A1.5 1.5 0 0 1 3 2h3.1c.4 0 .78.16 1.06.44L8.2 3.5H13A1.5 1.5 0 0 1 14.5 5v1h-11L2 11.5v-8Zm.9 3.5h12.2l-1.4 5.8a1 1 0 0 1-.97.7H2.5a1 1 0 0 1-.97-1.24L2.4 7Z"
          />`
        : html`<path
            fill="currentColor"
            d="M1.5 3.5A1.5 1.5 0 0 1 3 2h3.1c.4 0 .78.16 1.06.44L8.2 3.5H13A1.5 1.5 0 0 1 14.5 5v7.5A1.5 1.5 0 0 1 13 14H3a1.5 1.5 0 0 1-1.5-1.5v-9Z"
          />`}
    </svg>`;
  }
  return html`<svg
    class="entry-icon file-icon"
    style="color:${fileIconColor(name)}"
    viewBox="0 0 16 16"
    width="13"
    height="13"
    aria-hidden="true"
  >
    <path
      fill="none"
      stroke="currentColor"
      stroke-width="1.3"
      stroke-linejoin="round"
      d="M4 2h5.2L12.5 5.3V13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Zm5 0v3.5h3.5"
    />
  </svg>`;
}

@customElement('file-tree')
export class FileTree extends LitElement {
  @property({ attribute: false }) entries: FileEntry[] = [];
  /** Map of file path → git status character for coloring */
  @property({ attribute: false }) gitStatus: Map<string, GitChangeStatus> = new Map();
  @state() private expandedPaths = new Set<string>();
  @property() selectedPath = '';
  @property({ type: Boolean }) actionsDisabled = false;
  @property({ type: Boolean }) disableUrlSync = false;
  @property({ type: Boolean }) expandAll = false;
  @property({ type: Boolean }) readOnly = false;
  @state() private _ctxMenu: { x: number; y: number; entry: FileEntry } | null = null;

  private readonly displayChoices = new ViewStateBindings(this, [
    viewBinding(
      TREE_OPEN_FIELD,
      () => (this.disableUrlSync ? browserViewState.get(TREE_OPEN_FIELD) : [...this.expandedPaths]),
      (value) => {
        if (!this.disableUrlSync) this.expandedPaths = new Set(value);
      },
    ),
  ]);

  static styles = css`
    .ctx-item[aria-disabled='true'] {
      opacity: 0.5;
      cursor: default;
    }
    :host {
      display: block;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
      color: ${unsafeCSS(colors.textPrimary)};
      user-select: none;
      overflow-y: auto;
    }

    :host::-webkit-scrollbar {
      width: 6px;
    }
    :host::-webkit-scrollbar-thumb {
      background: ${unsafeCSS(colors.textMuted)};
      border-radius: 3px;
    }

    .row {
      display: flex;
      align-items: center;
      height: 24px;
      padding-right: ${unsafeCSS(spacing.md)};
      cursor: pointer;
      white-space: nowrap;
      border-radius: ${unsafeCSS(radii.sm)};
      transition: background 0.1s;
    }
    .row:hover {
      background: rgba(99, 102, 241, 0.1);
    }
    .row.selected {
      background: rgba(99, 102, 241, 0.2);
    }

    .indicator {
      width: 14px;
      flex-shrink: 0;
      text-align: center;
      font-size: 10px;
      color: ${unsafeCSS(colors.textMuted)};
    }

    .entry-icon {
      flex-shrink: 0;
      margin-right: 5px;
    }
    .entry-icon.dir-icon {
      color: #818cf8;
    }

    .name {
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .name.dir {
      color: ${unsafeCSS(colors.textPrimary)};
      font-weight: 500;
    }
    .name.file {
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .row.ignored .name,
    .row.ignored .indicator,
    .row.ignored .entry-icon {
      opacity: 0.4;
    }

    .git-badge {
      margin-left: auto;
      padding-left: ${unsafeCSS(spacing.md)};
      font-size: 10px;
      font-weight: 700;
      flex-shrink: 0;
    }

    .size {
      padding-left: ${unsafeCSS(spacing.md)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      color: ${unsafeCSS(colors.textMuted)};
      flex-shrink: 0;
    }

    .ctx-menu {
      position: fixed;
      z-index: 1000;
      min-width: 160px;
      background: ${unsafeCSS(colors.bgCard)};
      border: 1px solid #2a2a44;
      border-radius: 6px;
      padding: 4px 0;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
    }

    .ctx-item {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 5px 12px;
      font-size: ${unsafeCSS(fonts.sizeSm)};
      color: ${unsafeCSS(colors.textSecondary)};
      cursor: pointer;
      white-space: nowrap;
    }

    .ctx-item:hover {
      background: rgba(99, 102, 241, 0.15);
      color: ${unsafeCSS(colors.textPrimary)};
    }

    .ctx-item.danger:hover {
      background: rgba(255, 68, 68, 0.15);
      color: ${unsafeCSS(colors.statusFail)};
    }

    .ctx-sep {
      height: 1px;
      background: #2a2a44;
      margin: 4px 0;
    }

    .ctx-hint {
      color: ${unsafeCSS(colors.textMuted)};
      font-size: ${unsafeCSS(fonts.sizeXs)};
      margin-left: auto;
      padding-left: 16px;
    }
  `;

  updated(changed: Map<string, unknown>) {
    if (changed.has('selectedPath') && this.selectedPath) {
      this._revealPath(this.selectedPath);
    }
  }

  /** Expand all ancestor directories so the given path is visible in the tree */
  private _revealPath(filePath: string) {
    const parts = filePath.split('/');
    if (parts.length <= 1) return;
    let changed = false;
    const next = new Set(this.expandedPaths);
    for (let i = 1; i < parts.length; i++) {
      const ancestor = parts.slice(0, i).join('/');
      if (!next.has(ancestor)) {
        next.add(ancestor);
        changed = true;
      }
    }
    if (changed) {
      this.expandedPaths = next;
    }
  }

  private _toggleDir(path: string) {
    const next = new Set(this.expandedPaths);
    if (next.has(path)) {
      next.delete(path);
    } else {
      next.add(path);
      this.dispatchEvent(
        new CustomEvent('dir-expand', {
          detail: { path },
          bubbles: true,
          composed: true,
        }),
      );
    }
    this.expandedPaths = next;
  }

  private _selectFile(path: string) {
    this.selectedPath = path;
    this.dispatchEvent(
      new CustomEvent('file-select', {
        detail: { path },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private _pinFile(path: string) {
    this.selectedPath = path;
    this.dispatchEvent(
      new CustomEvent('file-pin', {
        detail: { path },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private _showCtxMenu(e: MouseEvent, entry: FileEntry) {
    e.preventDefault();
    this._ctxMenu = { x: e.clientX, y: e.clientY, entry };
    // Close on next click anywhere
    const close = () => {
      this._ctxMenu = null;
      document.removeEventListener('click', close);
    };
    setTimeout(() => document.addEventListener('click', close), 0);
  }

  private _ctxAction(action: string) {
    if (this.actionsDisabled && ['new-file', 'new-folder', 'rename', 'delete'].includes(action))
      return;
    if (!this._ctxMenu) return;
    const entry = this._ctxMenu.entry;
    this._ctxMenu = null;
    this.dispatchEvent(
      new CustomEvent('tree-action', {
        detail: { action, path: entry.path, type: entry.type },
        bubbles: true,
        composed: true,
      }),
    );
  }

  /** Get the git status for a file, or the "highest priority" status for a directory */
  private _getStatus(entry: FileEntry): GitChangeStatus | null {
    // Direct file match
    const direct = this.gitStatus.get(entry.path);
    if (direct) return direct;

    // For directories, check if any child path starts with this dir
    if (entry.type === 'directory') {
      const prefix = entry.path + '/';
      for (const [path, status] of this.gitStatus) {
        if (path.startsWith(prefix)) return status;
      }
    }
    return null;
  }

  private _gitColor(entry: FileEntry): string {
    const status = this._getStatus(entry);
    if (!status) return '';
    return `color: ${gitStatusColor(status)}`;
  }

  private _gitBadge(entry: FileEntry) {
    if (entry.type === 'directory') return nothing;
    const status = this.gitStatus.get(entry.path);
    if (!status) return nothing;
    const color = gitStatusColor(status);
    return html`<span class="git-badge" style="color:${color}">${status}</span>`;
  }

  private _formatSize(bytes?: number): string {
    if (bytes == null) return '';
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
    return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
  }

  private _hoverFile(path: string, entering: boolean) {
    this.dispatchEvent(
      new CustomEvent(entering ? 'file-hover' : 'file-hover-end', {
        detail: { path },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private _renderEntries(entries: FileEntry[], depth: number): unknown[] {
    const sorted = [...entries].sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    return sorted.map((entry) => {
      const indent = depth * 14 + 4;
      const isDir = entry.type === 'directory';
      const expanded = this.expandAll || this.expandedPaths.has(entry.path);

      return html`
        <div
          class="row ${!isDir && this.selectedPath === entry.path ? 'selected' : ''} ${entry.ignored
            ? 'ignored'
            : ''}"
          data-path=${entry.path}
          style="padding-left: ${indent}px"
          @click=${() => (isDir ? this._toggleDir(entry.path) : this._selectFile(entry.path))}
          @dblclick=${() => {
            if (!isDir) this._pinFile(entry.path);
          }}
          @pointerenter=${() => {
            if (!isDir) this._hoverFile(entry.path, true);
          }}
          @pointerleave=${() => {
            if (!isDir) this._hoverFile(entry.path, false);
          }}
          @contextmenu=${(e: MouseEvent) => this._showCtxMenu(e, entry)}
        >
          <span class="indicator">${isDir ? (expanded ? '\u25BE' : '\u25B8') : ''}</span>
          ${renderEntryIcon(isDir, expanded, entry.name)}
          <span class="name ${isDir ? 'dir' : 'file'}" style="${this._gitColor(entry)}"
            >${entry.name}</span
          >
          ${this._gitBadge(entry)}
          ${entry.size != null
            ? html`<span class="size">${this._formatSize(entry.size)}</span>`
            : nothing}
        </div>
        ${isDir && expanded && entry.children
          ? this._renderEntries(entry.children, depth + 1)
          : nothing}
      `;
    });
  }

  private _renderCtxMenu() {
    if (!this._ctxMenu) return nothing;
    const { x, y, entry } = this._ctxMenu;
    const isDir = entry.type === 'directory';
    if (this.readOnly) {
      return html`
        <div class="ctx-menu" style="left:${x}px; top:${y}px">
          <div class="ctx-item" @click=${() => this._ctxAction('copy-path')}>Copy Path</div>
        </div>
      `;
    }

    return html`
      <div class="ctx-menu" style="left:${x}px; top:${y}px">
        ${isDir
          ? html`
              <div
                class="ctx-item"
                aria-disabled=${this.actionsDisabled}
                title=${this.actionsDisabled ? AVAILABLE_AFTER_REFRESH : ''}
                @click=${() => this._ctxAction('new-file')}
              >
                New File Here
              </div>
              <div
                class="ctx-item"
                aria-disabled=${this.actionsDisabled}
                title=${this.actionsDisabled ? AVAILABLE_AFTER_REFRESH : ''}
                @click=${() => this._ctxAction('new-folder')}
              >
                New Folder
              </div>
              <div class="ctx-item" @click=${() => this._ctxAction('pin-folder')}>Pin Folder</div>
              <div class="ctx-sep"></div>
            `
          : ''}
        <div
          class="ctx-item"
          aria-disabled=${this.actionsDisabled}
          title=${this.actionsDisabled ? AVAILABLE_AFTER_REFRESH : ''}
          @click=${() => this._ctxAction('rename')}
        >
          Rename
        </div>
        <div class="ctx-item" @click=${() => this._ctxAction('copy-path')}>Copy Path</div>
        <div class="ctx-item" @click=${() => this._ctxAction('reveal')}>Reveal in Finder</div>
        <div class="ctx-sep"></div>
        <div
          class="ctx-item danger"
          aria-disabled=${this.actionsDisabled}
          title=${this.actionsDisabled ? AVAILABLE_AFTER_REFRESH : ''}
          @click=${() => this._ctxAction('delete')}
        >
          Delete
        </div>
      </div>
    `;
  }

  render() {
    if (!this.entries.length) {
      return html`<div
        style="padding: ${spacing.lg}; color: ${colors.textMuted}; font-size: ${fonts.sizeSm}"
      >
        No files
      </div>`;
    }
    return html`${this._renderEntries(this.entries, 0)}${this._renderCtxMenu()}`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'file-tree': FileTree;
  }
}
