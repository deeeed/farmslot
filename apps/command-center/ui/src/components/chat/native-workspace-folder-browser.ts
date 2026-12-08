import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { Methods, type NativeNodeListDirResult } from '@farmslot/protocol';

import { colors, fonts, radii } from '../../styles/theme-tokens.js';

import { formatShortCwd } from './native-session-cwd-chip.js';

export interface FolderBrowserApi {
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}

export interface FolderBreadcrumb {
  label: string;
  path: string;
}

function trimSlash(value: string): string {
  const trimmed = value.trim();
  return trimmed.length > 1 && trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
}

function isUnderRoot(target: string, root: string): boolean {
  const normalizedTarget = trimSlash(target);
  const normalizedRoot = trimSlash(root);
  if (normalizedTarget === normalizedRoot) return true;
  const prefix = normalizedRoot === '/' ? '/' : `${normalizedRoot}/`;
  return normalizedTarget.startsWith(prefix);
}

/**
 * Build clickable breadcrumbs from the deepest matching authorized root down to `currentPath`.
 */
export function buildFolderBreadcrumbs(
  currentPath: string,
  allowedRoots: readonly string[],
  homeDirectory?: string,
): FolderBreadcrumb[] {
  const normalized = trimSlash(currentPath);
  if (!normalized) return [];
  const matchingRoots = allowedRoots
    .map(trimSlash)
    .filter((root) => root && isUnderRoot(normalized, root))
    .sort((a, b) => b.length - a.length);
  const root = matchingRoots[0];
  if (!root) {
    return [{ label: formatShortCwd(normalized, homeDirectory), path: normalized }];
  }
  const rootLabel = formatShortCwd(root, homeDirectory) || root;
  const crumbs: FolderBreadcrumb[] = [{ label: rootLabel, path: root }];
  if (normalized === root) return crumbs;
  const rel = root === '/' ? normalized.slice(1) : normalized.slice(root.length + 1);
  let acc = root;
  for (const segment of rel.split('/').filter(Boolean)) {
    acc = acc === '/' ? `/${segment}` : `${acc}/${segment}`;
    crumbs.push({ label: segment, path: acc });
  }
  return crumbs;
}

@customElement('native-workspace-folder-browser')
export class NativeWorkspaceFolderBrowser extends LitElement {
  @property() executionNodeId = '';
  @property() path = '';
  @property({ attribute: false }) allowedRoots: readonly string[] = [];
  @property() homeDirectory = '';
  @property({ type: Boolean }) disabled = false;
  @property({ attribute: false }) api?: FolderBrowserApi;

  @state() listing: NativeNodeListDirResult | null = null;
  @state() loading = false;
  @state() error = '';

  private requestSeq = 0;
  private lastLoadedKey = '';

  static override styles = css`
    :host {
      display: grid;
      gap: 8px;
      min-width: 0;
      font-family: ${unsafeCSS(fonts.mono)};
    }
    * {
      box-sizing: border-box;
    }
    button {
      font: inherit;
      color: inherit;
    }
    .browser {
      border: 1px solid #2d2d4a;
      border-radius: ${unsafeCSS(radii.md)};
      background: ${unsafeCSS(colors.bgInput)};
      overflow: hidden;
      display: grid;
    }
    .browser-bar {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 6px 8px;
      border-bottom: 1px solid #24243e;
      background: ${unsafeCSS(colors.bgCard)};
      min-width: 0;
    }
    .nav-btn {
      flex: none;
      padding: 3px 8px;
      border-radius: ${unsafeCSS(radii.sm)};
      border: 1px solid #323252;
      background: ${unsafeCSS(colors.bgSurface)};
      color: ${unsafeCSS(colors.textPrimary)};
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }
    .nav-btn:hover:not(:disabled) {
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .nav-btn:disabled {
      opacity: 0.42;
      cursor: not-allowed;
    }
    .nav-btn--select {
      border-color: rgba(99, 102, 241, 0.5);
      background: rgba(99, 102, 241, 0.2);
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .breadcrumbs {
      flex: 1;
      min-width: 0;
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 2px;
      font-size: 11px;
    }
    .crumb {
      border: 0;
      background: transparent;
      color: ${unsafeCSS(colors.textSecondary)};
      padding: 2px 4px;
      border-radius: ${unsafeCSS(radii.sm)};
      cursor: pointer;
      max-width: 180px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .crumb:hover {
      background: rgba(99, 102, 241, 0.16);
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .crumb--current {
      color: ${unsafeCSS(colors.textPrimary)};
      font-weight: 600;
    }
    .crumb-sep {
      color: ${unsafeCSS(colors.textMuted)};
      user-select: none;
    }
    .roots-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      padding: 6px 8px;
      border-bottom: 1px solid #24243e;
      background: rgba(10, 10, 18, 0.35);
    }
    .root-pill {
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid #323252;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textSecondary)};
      font-size: 10px;
      font-weight: 600;
      cursor: pointer;
    }
    .root-pill:hover,
    .root-pill[aria-pressed='true'] {
      border-color: ${unsafeCSS(colors.accent)};
      background: rgba(99, 102, 241, 0.2);
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .entries {
      max-height: 210px;
      overflow-y: auto;
      display: grid;
      padding: 4px;
      gap: 2px;
    }
    .entry {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 8px;
      border: 1px solid transparent;
      border-radius: ${unsafeCSS(radii.sm)};
      background: transparent;
      color: ${unsafeCSS(colors.textPrimary)};
      font-size: 12px;
      text-align: left;
      cursor: pointer;
    }
    .entry:hover {
      background: ${unsafeCSS(colors.bgCardHover)};
      border-color: rgba(129, 140, 248, 0.4);
    }
    .entry-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }
    .entry-arrow {
      color: ${unsafeCSS(colors.textMuted)};
      font-size: 11px;
      flex: none;
    }
    .status-row {
      padding: 12px 10px;
      font-size: 11px;
      color: ${unsafeCSS(colors.textSecondary)};
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .status-row--error {
      color: ${unsafeCSS(colors.statusFail)};
    }
    .truncated-note {
      padding: 4px 8px 6px;
      font-size: 10px;
      color: ${unsafeCSS(colors.textMuted)};
      border-top: 1px solid #24243e;
    }
  `;

  protected override updated(changed: Map<string, unknown>): void {
    if (this.disabled || !this.executionNodeId) return;
    if (changed.has('executionNodeId') || changed.has('disabled')) {
      this.listing = null;
      this.error = '';
      this.lastLoadedKey = '';
      void this.browse(this.path.trim() || undefined, false);
      return;
    }
    if (changed.has('path')) {
      const trimmed = trimSlash(this.path);
      const key = `${this.executionNodeId}\0${trimmed}`;
      if (
        trimmed &&
        (trimmed.startsWith('/') || trimmed === '~' || trimmed.startsWith('~/')) &&
        key !== this.lastLoadedKey &&
        trimmed !== this.listing?.path
      ) {
        void this.browse(trimmed, false);
      }
    }
  }

  public async browse(targetPath?: string, emitNavigate = true): Promise<void> {
    if (this.disabled || !this.executionNodeId) return;
    const seq = ++this.requestSeq;
    const nodeId = this.executionNodeId;
    this.loading = true;
    this.error = '';
    try {
      const client = this.api ?? (await import('../../gateway-client.js')).gateway;
      const params: Record<string, unknown> = { executionNodeId: nodeId };
      if (targetPath?.trim()) params.path = targetPath.trim();
      const result = await client.request<NativeNodeListDirResult>(
        Methods.NATIVE_NODE_LIST_DIR,
        params,
      );
      if (seq !== this.requestSeq || nodeId !== this.executionNodeId) return;
      this.listing = result;
      this.lastLoadedKey = `${nodeId}\0${result.path}`;
      if (emitNavigate || !this.path.trim()) {
        this.dispatchEvent(
          new CustomEvent<{ path: string }>('folder-navigate', {
            detail: { path: result.path },
            bubbles: true,
            composed: true,
          }),
        );
      }
    } catch (error) {
      if (seq !== this.requestSeq || nodeId !== this.executionNodeId) return;
      this.error = error instanceof Error ? error.message : String(error);
    } finally {
      if (seq === this.requestSeq) this.loading = false;
    }
  }

  private selectCurrent(): void {
    const chosen = this.listing?.path || this.path.trim();
    if (!chosen || this.disabled) return;
    this.dispatchEvent(
      new CustomEvent<{ path: string }>('folder-select', {
        detail: { path: chosen },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private renderEntries(fallbackRoot: string | undefined) {
    if (this.error) {
      return html`<div
        class="status-row status-row--error"
        data-testid="folder-browser-error"
        role="alert"
      >
        <span>${this.error}</span>
        ${fallbackRoot
          ? html`<button
              type="button"
              class="nav-btn"
              data-testid="folder-browser-reset-root"
              @click=${() => void this.browse(fallbackRoot, true)}
            >
              Go to root
            </button>`
          : nothing}
      </div>`;
    }
    if (this.loading && !this.listing) {
      return html`<div class="status-row" data-testid="folder-browser-loading">
        Loading folders…
      </div>`;
    }
    if (this.listing && this.listing.entries.length === 0) {
      return html`<div class="status-row" data-testid="folder-browser-empty">
        No subfolders here. Click Select to use this folder.
      </div>`;
    }
    return (this.listing?.entries ?? []).map(
      (entry) =>
        html`<button
          type="button"
          class="entry"
          role="listitem"
          data-testid="folder-browser-entry"
          data-folder-path=${entry.path}
          title=${entry.path}
          @click=${() => void this.browse(entry.path, true)}
        >
          <span class="entry-name">📁 ${entry.name}</span
          ><span class="entry-arrow" aria-hidden="true">→</span>
        </button>`,
    );
  }

  override render() {
    const roots = this.listing?.allowedRoots?.length
      ? this.listing.allowedRoots
      : this.allowedRoots;
    const activePath = this.listing?.path || this.path.trim();
    const crumbs = activePath ? buildFolderBreadcrumbs(activePath, roots, this.homeDirectory) : [];
    const parentPath = this.listing?.parentPath ?? null;
    return html`<div class="browser" data-testid="folder-browser">
      <div class="browser-bar">
        <button
          type="button"
          class="nav-btn"
          data-testid="folder-browser-up"
          title=${parentPath ? `Go up to ${parentPath}` : 'At authorized root'}
          ?disabled=${!parentPath || this.loading || this.disabled}
          @click=${() => parentPath && void this.browse(parentPath, true)}
        >
          ↑ Up
        </button>
        <div class="breadcrumbs" data-testid="folder-browser-breadcrumbs" aria-label="Folder path">
          ${crumbs.map(
            (crumb, index) =>
              html`${index > 0
                  ? html`<span class="crumb-sep" aria-hidden="true">/</span>`
                  : nothing}<button
                  type="button"
                  class="crumb ${index === crumbs.length - 1 ? 'crumb--current' : ''}"
                  data-testid="folder-browser-crumb"
                  title=${crumb.path}
                  @click=${() => void this.browse(crumb.path, true)}
                >
                  ${crumb.label}
                </button>`,
          )}
        </div>
        <button
          type="button"
          class="nav-btn nav-btn--select"
          data-testid="folder-browser-select-current"
          ?disabled=${!activePath || this.disabled}
          @click=${() => this.selectCurrent()}
        >
          Select
        </button>
      </div>
      ${roots.length > 1
        ? html`<div
            class="roots-bar"
            data-testid="folder-browser-roots"
            role="group"
            aria-label="Authorized roots"
          >
            ${roots.map(
              (root) =>
                html`<button
                  type="button"
                  class="root-pill"
                  data-testid="folder-browser-root"
                  aria-pressed=${String(Boolean(activePath && isUnderRoot(activePath, root)))}
                  title=${root}
                  @click=${() => void this.browse(root, true)}
                >
                  ${formatShortCwd(root, this.homeDirectory) || root}
                </button>`,
            )}
          </div>`
        : nothing}
      <div class="entries" data-testid="folder-browser-list" role="list">
        ${this.renderEntries(roots[0])}
      </div>
      ${this.listing?.truncated
        ? html`<div class="truncated-note">
            Showing first ${this.listing.entries.length} folders.
          </div>`
        : nothing}
    </div>`;
  }
}

export interface CustomFolderBrowserSectionOptions {
  executionNodeId: string;
  path: string;
  allowedRoots: readonly string[];
  homeDirectory: string;
  api?: FolderBrowserApi;
  onNavigate: (path: string) => void;
  onSelect: (path: string) => void;
}

export function renderCustomFolderBrowserSection(opts: CustomFolderBrowserSectionOptions) {
  return html`<div class="field">
    <span class="field-label">Browse authorized folders</span>
    <native-workspace-folder-browser
      data-testid="native-custom-folder-browser"
      .executionNodeId=${opts.executionNodeId}
      .path=${opts.path}
      .allowedRoots=${opts.allowedRoots}
      .homeDirectory=${opts.homeDirectory}
      .api=${opts.api}
      @folder-navigate=${(event: CustomEvent<{ path: string }>) =>
        opts.onNavigate(event.detail.path)}
      @folder-select=${(event: CustomEvent<{ path: string }>) => opts.onSelect(event.detail.path)}
    ></native-workspace-folder-browser>
  </div>`;
}

export function renderCustomQuickRootsSection(
  roots: readonly { path: string; label: string; kind: string }[],
  onPick: (path: string) => void,
) {
  if (roots.length === 0) return nothing;
  return html`<div class="roots-section">
    <span class="field-label">Quick roots & recent folders</span>
    <div class="root-chips" data-testid="native-custom-root-chips">
      ${roots.map(
        (root) =>
          html`<button
            type="button"
            class="root-chip"
            title=${root.path}
            @click=${() => onPick(root.path)}
          >
            <span class="root-chip-kind">${root.kind}</span><span>${root.label}</span
            ><span class="root-chip-path">${root.path}</span>
          </button>`,
      )}
    </div>
  </div>`;
}

declare global {
  interface HTMLElementTagNameMap {
    'native-workspace-folder-browser': NativeWorkspaceFolderBrowser;
  }
}
