import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { ifDefined } from 'lit/directives/if-defined.js';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { realPath } from '../slot-view/slot-view-model.js';

export interface TabInfo {
  path: string;
  type: 'file' | 'diff';
  pinned: boolean;
  /** Names a tab that shows no file. */
  label?: string;
}

function tabLabel(path: string, duplicateBasenames: ReadonlySet<string>): string {
  const resolved = realPath(path);
  const parts = resolved.split('/').filter(Boolean);
  const base = parts[parts.length - 1] ?? resolved;
  if (!duplicateBasenames.has(base) || parts.length < 2) return base;
  return `${parts[parts.length - 2]}/${base}`;
}

export const MAX_RECENT_WORKSPACE_TABS = 6;

export interface RecentWorkspaceTab {
  path: string;
  display: 'source' | 'diff';
  external?: boolean;
  lastUsedAt: number;
}

/**
 * Adds or updates a file in a bounded recent-tabs list. Existing tabs keep their visual slot while
 * refreshing `display` and recency; exceeding `maxTabs` evicts the least recently used tab.
 */
export function recordRecentWorkspaceTab(
  tabs: readonly RecentWorkspaceTab[],
  incoming: Omit<RecentWorkspaceTab, 'lastUsedAt'>,
  now = Date.now(),
  maxTabs = MAX_RECENT_WORKSPACE_TABS,
): RecentWorkspaceTab[] {
  if (!incoming.path) return [...tabs];
  const existingIndex = tabs.findIndex((tab) => tab.path === incoming.path);
  if (existingIndex >= 0) {
    return tabs.map((tab, index) =>
      index === existingIndex ? { ...tab, ...incoming, lastUsedAt: now } : tab,
    );
  }
  const next: RecentWorkspaceTab[] = [...tabs, { ...incoming, lastUsedAt: now }];
  if (next.length <= maxTabs) return next;
  let oldestIndex = 0;
  for (let i = 1; i < next.length - 1; i++) {
    if (next[i].lastUsedAt < next[oldestIndex].lastUsedAt) {
      oldestIndex = i;
    }
  }
  next.splice(oldestIndex, 1);
  return next;
}

export function closeRecentWorkspaceTab(
  tabs: readonly RecentWorkspaceTab[],
  pathToClose: string,
  activePath: string,
): { tabs: RecentWorkspaceTab[]; nextActive?: RecentWorkspaceTab } {
  const index = tabs.findIndex((tab) => tab.path === pathToClose);
  if (index < 0) return { tabs: [...tabs] };
  const next = tabs.filter((_, idx) => idx !== index);
  if (activePath !== pathToClose) {
    return { tabs: next };
  }
  const nextActive = next[index] ?? next[index - 1];
  return { tabs: next, nextActive };
}

@customElement('tab-bar')
export class TabBar extends LitElement {
  @property({ attribute: false }) tabs: TabInfo[] = [];
  @property() activeTab = '';
  /** Tabs take the focus: arrows, Home and End choose one, and Delete closes it. */
  @property({ type: Boolean }) keys = false;

  static styles = css`
    :host {
      display: flex;
      align-items: stretch;
      height: 30px;
      background: ${unsafeCSS(colors.bgSurface)};
      border-bottom: 1px solid ${unsafeCSS(colors.bgCard)};
      overflow-x: auto;
      overflow-y: hidden;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
    }

    :host::-webkit-scrollbar {
      height: 2px;
    }
    :host::-webkit-scrollbar-thumb {
      background: ${unsafeCSS(colors.textMuted)};
      border-radius: 1px;
    }

    .tab {
      display: flex;
      align-items: center;
      gap: ${unsafeCSS(spacing.sm)};
      padding: 0 ${unsafeCSS(spacing.lg)};
      cursor: pointer;
      white-space: nowrap;
      color: ${unsafeCSS(colors.textSecondary)};
      border-bottom: 2px solid transparent;
      transition:
        color 0.1s,
        border-color 0.1s;
      flex-shrink: 0;
    }

    .tab:hover {
      color: ${unsafeCSS(colors.textPrimary)};
      background: rgba(99, 102, 241, 0.05);
    }

    .tab:focus-visible {
      outline: 1px solid ${unsafeCSS(colors.accent)};
      outline-offset: -1px;
    }

    .tab.active {
      color: ${unsafeCSS(colors.textPrimary)};
      border-bottom-color: ${unsafeCSS(colors.accent)};
    }

    .tab.preview .tab-name {
      font-style: italic;
    }

    .diff-indicator {
      font-size: 9px;
      padding: 0 3px;
      border-radius: 3px;
      background: ${unsafeCSS(colors.accent)}22;
      color: ${unsafeCSS(colors.textAccent)};
      font-weight: 700;
    }

    .close {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 16px;
      height: 16px;
      border-radius: ${unsafeCSS(radii.sm)};
      font-size: 10px;
      color: ${unsafeCSS(colors.textMuted)};
      opacity: 0;
      transition:
        opacity 0.1s,
        background 0.1s;
    }

    .tab.active .close {
      opacity: 1;
    }

    .tab:hover .close {
      opacity: 1;
    }

    .close:hover {
      background: rgba(255, 68, 68, 0.2);
      color: ${unsafeCSS(colors.statusFail)};
    }
  `;

  private _select(path: string) {
    this.dispatchEvent(
      new CustomEvent('tab-select', {
        detail: { path },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private _pin(path: string) {
    this.dispatchEvent(
      new CustomEvent('tab-pin', {
        detail: { path },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private _close(path: string, e: Pick<Event, 'stopPropagation'>) {
    e.stopPropagation();
    this.dispatchEvent(
      new CustomEvent('tab-close', {
        detail: { path },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private _auxClick(
    path: string,
    e: Pick<MouseEvent, 'button' | 'preventDefault' | 'stopPropagation'>,
  ) {
    if (e.button !== 1) return;
    e.preventDefault();
    this._close(path, e);
  }

  private _key(event: KeyboardEvent) {
    const { key, altKey, ctrlKey, metaKey } = event;
    if (altKey || ctrlKey || metaKey) return;
    if (key === 'Delete') {
      event.preventDefault();
      this._close(this.activeTab, event);
    } else {
      const at = this.tabs.findIndex((tab) => tab.path === this.activeTab);
      const to = {
        ArrowLeft: this.tabs.at(at - 1),
        ArrowRight: this.tabs[(at + 1) % this.tabs.length],
        Home: this.tabs[0],
        End: this.tabs.at(-1),
      }[key];
      if (!to) return;
      event.preventDefault();
      this._select(to.path);
    }
    // The owner shows another tab in its own update.
    requestAnimationFrame(() =>
      this.renderRoot.querySelector<HTMLElement>('.tab[tabindex="0"]')?.focus(),
    );
  }

  render() {
    const baseCounts = new Map<string, number>();
    for (const tab of this.tabs) {
      const resolved = realPath(tab.path);
      const base = resolved.split('/').filter(Boolean).at(-1) ?? resolved;
      baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
    }
    const duplicates = new Set<string>();
    for (const [base, count] of baseCounts) {
      if (count > 1) duplicates.add(base);
    }
    return html`
      ${this.tabs.map((tab) => {
        const displayPath = realPath(tab.path);
        const label = tab.label ?? tabLabel(tab.path, duplicates);
        const active = this.activeTab === tab.path;
        return html`
          <div
            class="tab ${active ? 'active' : ''} ${!tab.pinned ? 'preview' : ''}"
            role="tab"
            aria-selected=${active}
            data-testid="workspace-open-tab"
            data-path=${tab.path}
            title=${tab.label ?? displayPath}
            tabindex=${ifDefined(this.keys ? (active ? 0 : -1) : undefined)}
            @keydown=${this.keys ? (e: KeyboardEvent) => this._key(e) : nothing}
            @click=${() => this._select(tab.path)}
            @dblclick=${() => this._pin(tab.path)}
            @auxclick=${(e: MouseEvent) => this._auxClick(tab.path, e)}
          >
            ${tab.type === 'diff' ? html`<span class="diff-indicator">D</span>` : nothing}
            <span class="tab-name">${label}</span>
            <span
              class="close"
              role="button"
              data-testid="workspace-tab-close"
              aria-label=${`Close ${label}`}
              title=${`Close ${displayPath}`}
              @click=${(e: Event) => this._close(tab.path, e)}
              >x</span
            >
          </div>
        `;
      })}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'tab-bar': TabBar;
  }
}
