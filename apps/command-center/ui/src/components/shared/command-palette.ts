import { css, html, LitElement, nothing, type PropertyValues, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';

import {
  clampPaletteActiveIndex,
  COMMAND_PALETTE_CATEGORY_ORDER,
  type CommandPaletteCategory,
  type CommandPaletteItem,
  filterCommandPaletteItems,
  stepPaletteIndex,
} from './command-palette-model.js';
import type { PaletteSessionResults } from './command-palette-sessions.js';

@customElement('command-palette')
export class CommandPalette extends LitElement {
  @property({ type: Boolean }) open = false;
  @property({ attribute: false }) items: readonly CommandPaletteItem[] = [];

  @state() private query = '';
  @state() private activeIndex = 0;
  sessionResults: PaletteSessionResults = { query: '', items: [] };

  private previouslyFocusedElement: HTMLElement | null = null;
  private closedBySelection = false;
  private ignorePointerSelection = false;

  static styles = css`
    :host {
      display: contents;
    }
    .backdrop {
      position: fixed;
      inset: 0;
      z-index: 1300;
      display: flex;
      align-items: flex-start;
      justify-content: center;
      padding: min(12vh, 96px) ${unsafeCSS(spacing.xl)} ${unsafeCSS(spacing.xl)};
      background: rgba(5, 6, 12, 0.72);
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      box-sizing: border-box;
    }
    .dialog {
      width: min(620px, 100%);
      max-height: min(72vh, 560px);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      border-radius: 14px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(18, 19, 30, 0.94);
      color: ${unsafeCSS(colors.textPrimary)};
      font-family: ${unsafeCSS(fonts.mono)};
      box-shadow:
        0 28px 80px rgba(0, 0, 0, 0.65),
        0 0 0 1px rgba(99, 102, 241, 0.16);
    }
    .search-bar {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 12px 14px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.09);
      background: rgba(255, 255, 255, 0.02);
    }
    .search-icon {
      color: ${unsafeCSS(colors.accent)};
      font-size: 14px;
      font-weight: 700;
      flex-shrink: 0;
    }
    .search-input {
      flex: 1;
      min-width: 0;
      border: 0;
      outline: none;
      background: transparent;
      color: ${unsafeCSS(colors.textPrimary)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeMd)};
    }
    .search-input::placeholder {
      color: ${unsafeCSS(colors.textMuted)};
    }
    .esc-hint {
      flex-shrink: 0;
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 5px;
      padding: 2px 6px;
      color: ${unsafeCSS(colors.textMuted)};
      font-size: 10px;
      font-weight: 600;
      background: rgba(255, 255, 255, 0.04);
    }
    .results {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      padding: 8px;
    }
    .group {
      margin-bottom: 8px;
    }
    .group:last-child {
      margin-bottom: 0;
    }
    .group-label {
      padding: 4px 10px 4px;
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: ${unsafeCSS(colors.textMuted)};
    }
    .item {
      width: 100%;
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 8px 10px;
      border: 1px solid transparent;
      border-radius: 8px;
      background: transparent;
      color: ${unsafeCSS(colors.textPrimary)};
      font-family: ${unsafeCSS(fonts.mono)};
      text-align: left;
      cursor: pointer;
      transition:
        background 0.12s ease,
        border-color 0.12s ease;
    }
    .item:hover,
    .item[data-active='true'] {
      background: rgba(99, 102, 241, 0.16);
      border-color: rgba(99, 102, 241, 0.45);
    }
    .item-icon {
      width: 24px;
      height: 24px;
      border-radius: ${unsafeCSS(radii.md)};
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid rgba(255, 255, 255, 0.08);
      color: ${unsafeCSS(colors.accent)};
      font-size: 12px;
      font-weight: 700;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .item-body {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .item-title {
      font-size: ${unsafeCSS(fonts.sizeSm)};
      font-weight: 600;
      color: ${unsafeCSS(colors.textPrimary)};
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .item-subtitle {
      font-size: 11px;
      color: ${unsafeCSS(colors.textMuted)};
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .item-meta {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .badge {
      font-size: 10px;
      font-weight: 700;
      padding: 2px 7px;
      border-radius: 999px;
      border: 1px solid rgba(255, 255, 255, 0.12);
      color: ${unsafeCSS(colors.textSecondary)};
      background: rgba(255, 255, 255, 0.05);
    }
    .badge[data-tone='ok'] {
      border-color: rgba(0, 255, 136, 0.4);
      background: rgba(0, 255, 136, 0.12);
      color: ${unsafeCSS(colors.statusOk)};
    }
    .badge[data-tone='warn'] {
      border-color: rgba(245, 158, 11, 0.45);
      background: rgba(245, 158, 11, 0.14);
      color: ${unsafeCSS(colors.statusWarn)};
    }
    .badge[data-tone='fail'] {
      border-color: rgba(239, 68, 68, 0.5);
      background: rgba(239, 68, 68, 0.16);
      color: ${unsafeCSS(colors.statusFail)};
    }
    .badge[data-tone='accent'] {
      border-color: rgba(99, 102, 241, 0.5);
      background: rgba(99, 102, 241, 0.18);
      color: ${unsafeCSS(colors.accentHover)};
    }
    .shortcut {
      font-size: 10px;
      font-weight: 600;
      padding: 2px 6px;
      border-radius: 5px;
      border: 1px solid rgba(255, 255, 255, 0.12);
      color: ${unsafeCSS(colors.textMuted)};
      background: rgba(255, 255, 255, 0.04);
    }
    .empty {
      padding: 28px 16px;
      text-align: center;
      color: ${unsafeCSS(colors.textMuted)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
    }
    .footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 8px 14px;
      border-top: 1px solid rgba(255, 255, 255, 0.08);
      background: rgba(0, 0, 0, 0.22);
      color: ${unsafeCSS(colors.textMuted)};
      font-size: 10px;
    }
    .footer-hints {
      display: inline-flex;
      align-items: center;
      gap: 10px;
    }
    .footer kbd {
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 4px;
      padding: 1px 4px;
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: 10px;
      background: rgba(255, 255, 255, 0.05);
      color: ${unsafeCSS(colors.textSecondary)};
    }
  `;

  protected override willUpdate(changed: PropertyValues): void {
    if (changed.has('open') && this.open) {
      if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
        this.previouslyFocusedElement = document.activeElement;
      } else {
        this.previouslyFocusedElement = null;
      }
      this.closedBySelection = false;
      this.ignorePointerSelection = false;
      this.query = '';
      this.activeIndex = 0;
    }
    if (changed.has('query') && this.open)
      void import('./command-palette-sessions.js').then((m) =>
        m.searchPaletteSessions(this, this.query),
      );
    if (this.open && (changed.has('items') || changed.has('query') || changed.has('activeIndex'))) {
      const { ordered } = this.buildGroupedResults();
      const clamped = clampPaletteActiveIndex(ordered.length, this.activeIndex);
      if (clamped !== this.activeIndex) {
        this.activeIndex = clamped;
      }
    }
  }

  protected override updated(changed: PropertyValues): void {
    if (changed.has('open')) {
      if (this.open) {
        void this.updateComplete.then(() => {
          const input = this.renderRoot.querySelector<HTMLInputElement>('.search-input');
          input?.focus();
          input?.select();
        });
      } else {
        const restoreTarget = this.previouslyFocusedElement;
        this.previouslyFocusedElement = null;
        if (!this.closedBySelection && restoreTarget && restoreTarget.isConnected) {
          restoreTarget.focus();
        }
        this.closedBySelection = false;
      }
    }
  }

  private buildGroupedResults(): {
    groups: Array<{
      category: CommandPaletteCategory;
      entries: Array<{ item: CommandPaletteItem; flatIndex: number }>;
    }>;
    ordered: CommandPaletteItem[];
  } {
    const filtered = filterCommandPaletteItems(this.items, this.query);
    const ordered: CommandPaletteItem[] = [];
    const groups: Array<{
      category: CommandPaletteCategory;
      entries: Array<{ item: CommandPaletteItem; flatIndex: number }>;
    }> = [];
    const push = (category: CommandPaletteCategory, items: readonly CommandPaletteItem[]) => {
      if (items.length === 0) return;
      groups.push({
        category,
        entries: items.map((item) => ({ item, flatIndex: ordered.push(item) - 1 })),
      });
    };

    if (this.query.trim()) {
      const { query, items: sessions } = this.sessionResults; // rows of this exact query only
      const buckets = new Map<CommandPaletteCategory, CommandPaletteItem[]>();
      for (const item of [...filtered, ...(query === this.query.trim() ? sessions : [])])
        buckets.set(item.category, [...(buckets.get(item.category) ?? []), item]);
      for (const [category, items] of buckets) push(category, items);
    } else {
      for (const category of COMMAND_PALETTE_CATEGORY_ORDER) {
        push(
          category,
          filtered.filter((item) => item.category === category),
        );
      }
    }

    return { groups, ordered };
  }

  private close(): void {
    this.closedBySelection = false;
    this.dispatchEvent(new CustomEvent('palette-close', { bubbles: true, composed: true }));
  }

  private selectItem(item: CommandPaletteItem): void {
    this.closedBySelection = true;
    this.dispatchEvent(
      new CustomEvent<CommandPaletteItem>('palette-select', {
        detail: item,
        bubbles: true,
        composed: true,
      }),
    );
  }

  private handleKeyDown = (event: KeyboardEvent): void => {
    const { ordered } = this.buildGroupedResults();
    const clampedActive = clampPaletteActiveIndex(ordered.length, this.activeIndex);
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.close();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.ignorePointerSelection = true;
      this.activeIndex = stepPaletteIndex(ordered.length, clampedActive, 1);
      this.scrollActiveIntoView();
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.ignorePointerSelection = true;
      this.activeIndex = stepPaletteIndex(ordered.length, clampedActive, -1);
      this.scrollActiveIntoView();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const chosen = clampedActive >= 0 ? ordered[clampedActive] : undefined;
      if (chosen) this.selectItem(chosen);
    }
  };

  private scrollActiveIntoView(): void {
    void this.updateComplete.then(() => {
      const el = this.renderRoot.querySelector<HTMLElement>('.item[data-active="true"]');
      el?.scrollIntoView({ block: 'nearest' });
    });
  }

  private optionIdFor(flatIndex: number): string {
    return `cc-command-palette-option-${flatIndex}`;
  }

  override render() {
    if (!this.open) return nothing;
    const { groups: grouped, ordered } = this.buildGroupedResults();
    const clampedActive = clampPaletteActiveIndex(ordered.length, this.activeIndex);
    const activeDescendantId = clampedActive >= 0 ? this.optionIdFor(clampedActive) : '';

    return html`
      <div
        class="backdrop"
        data-testid="cc-command-palette"
        @click=${() => this.close()}
        @keydown=${this.handleKeyDown}
      >
        <section
          class="dialog"
          role="dialog"
          aria-modal="true"
          aria-label="Quick-Jump Command Palette"
          @click=${(event: Event) => event.stopPropagation()}
        >
          <div class="search-bar">
            <span class="search-icon" aria-hidden="true">⌘</span>
            <input
              type="text"
              class="search-input"
              role="combobox"
              aria-expanded="true"
              aria-controls="cc-command-palette-listbox"
              aria-activedescendant=${activeDescendantId || nothing}
              data-testid="cc-command-palette-input"
              aria-label="Jump to view, run, slot, session, PR, or action"
              placeholder="Jump to view, run, slot, session, PR, or action…"
              .value=${this.query}
              @input=${(event: Event) => {
                this.query = (event.target as HTMLInputElement).value;
                this.activeIndex = 0;
              }}
            />
            <kbd class="esc-hint">ESC</kbd>
          </div>
          <div
            id="cc-command-palette-listbox"
            class="results"
            role="listbox"
            aria-label="Command results"
            @pointermove=${() => {
              this.ignorePointerSelection = false;
            }}
          >
            ${ordered.length === 0
              ? html`<div class="empty" data-testid="cc-command-palette-empty">
                  No matching views, runs, slots, or actions for “${this.query.trim()}”.
                </div>`
              : grouped.map(
                  (group) => html`
                    <div class="group">
                      <div class="group-label">${group.category}</div>
                      ${group.entries.map(({ item, flatIndex }) => {
                        const active = flatIndex === clampedActive;
                        return html`
                          <button
                            id=${this.optionIdFor(flatIndex)}
                            type="button"
                            role="option"
                            aria-selected=${active ? 'true' : 'false'}
                            data-active=${active ? 'true' : 'false'}
                            data-testid=${`cc-command-palette-item-${item.id}`}
                            class="item"
                            @mouseenter=${() => {
                              if (!this.ignorePointerSelection) {
                                this.activeIndex = flatIndex;
                              }
                            }}
                            @pointermove=${() => {
                              if (!this.ignorePointerSelection && this.activeIndex !== flatIndex) {
                                this.activeIndex = flatIndex;
                              }
                            }}
                            @click=${() => this.selectItem(item)}
                          >
                            <span class="item-icon" aria-hidden="true">${item.icon}</span>
                            <span class="item-body">
                              <span class="item-title">${item.title}</span>
                              ${item.subtitle
                                ? html`<span class="item-subtitle">${item.subtitle}</span>`
                                : nothing}
                            </span>
                            <span class="item-meta">
                              ${item.badge
                                ? html`<span class="badge" data-tone=${item.badgeTone ?? 'muted'}>
                                    ${item.badge}
                                  </span>`
                                : nothing}
                              ${item.shortcut
                                ? html`<kbd class="shortcut">${item.shortcut}</kbd>`
                                : nothing}
                            </span>
                          </button>
                        `;
                      })}
                    </div>
                  `,
                )}
          </div>
          <div class="footer">
            <span class="footer-hints">
              <span><kbd>↑</kbd><kbd>↓</kbd> navigate</span>
              <span><kbd>↵</kbd> open</span>
              <span><kbd>esc</kbd> close</span>
            </span>
            <span>${ordered.length} ${ordered.length === 1 ? 'result' : 'results'}</span>
          </div>
        </section>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'command-palette': CommandPalette;
  }
}
