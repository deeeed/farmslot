import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';

import { colors, fonts, radii, shadows, spacing } from '../../styles/theme-tokens.js';

import {
  filterSleekPickerOptions,
  groupSleekPickerOptions,
  handleSleekPickerKeydown,
  normalizeOptionLabel,
  resolveInitialActiveIndex,
  resolveSelectedOption,
  type SleekPickerBadgeTone,
  type SleekPickerFilterPill,
  type SleekPickerOption,
  trapModalTabKey,
} from './sleek-picker-model.js';

export interface SleekSelectChangeDetail {
  value: string;
  option?: SleekPickerOption;
}

const VALID_BADGE_TONES = new Set<SleekPickerBadgeTone>([
  'default',
  'accent',
  'ok',
  'warn',
  'fail',
]);

function parseBadgeTone(raw: string | null | undefined): SleekPickerBadgeTone | undefined {
  if (!raw) return undefined;
  return VALID_BADGE_TONES.has(raw as SleekPickerBadgeTone)
    ? (raw as SleekPickerBadgeTone)
    : undefined;
}

/**
 * Reusable dark-themed modal / popover option picker.
 * Accepts either a `.options` property array or declarative light-DOM `<option>` elements
 * (read strictly as data; never renders a native `<select>`).
 */
@customElement('sleek-select')
export class SleekSelect extends LitElement {
  static formAssociated = true;

  @property() value = '';
  @property({ attribute: false }) options: SleekPickerOption[] = [];
  @property({ attribute: false }) filterPills: SleekPickerFilterPill[] = [];
  @property() activeFilter = 'all';
  @property() mode: 'modal' | 'popover' = 'modal';
  @property() heading = 'Select an option';
  @property() description = '';
  @property() placeholder = 'Choose…';
  @property({ type: Boolean }) searchable = false;
  @property() searchPlaceholder = 'Search options…';
  @property({ type: Boolean, reflect: true }) disabled = false;
  @property({ type: Boolean, reflect: true }) compact = false;
  @property({ attribute: 'aria-label' }) override ariaLabel: string | null = null;

  @state() private opened = false;
  @state() private query = '';
  @state() private currentFilter = 'all';
  @state() private activeIndex = -1;
  @state() private fieldsetDisabled = false;

  private readonly internals =
    typeof this.attachInternals === 'function' ? this.attachInternals() : undefined;
  private observer?: MutationObserver;
  private readonly listboxId = `sleek-select-list-${Math.random().toString(36).slice(2, 9)}`;

  private readonly onDocumentClick = (event: Event) => {
    if (!this.opened || this.mode !== 'popover') return;
    if (!event.composedPath().includes(this)) {
      this.closePicker(false);
    }
  };

  private readonly onDocumentKeydown = (event: KeyboardEvent) => {
    if (!this.opened) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.closePicker(true);
      return;
    }
    if (event.key === 'Tab' && this.mode === 'modal') {
      this.trapDialogFocus(event);
    }
  };

  private trapDialogFocus(event: KeyboardEvent): void {
    const dialog = this.renderRoot.querySelector<HTMLElement>('.dialog');
    const active =
      this.renderRoot instanceof ShadowRoot
        ? this.renderRoot.activeElement
        : document.activeElement;
    trapModalTabKey(dialog, event, active);
  }

  static override styles = css`
    :host {
      display: inline-block;
      position: relative;
      min-width: 0;
      max-width: 100%;
      font-family: ${unsafeCSS(fonts.mono)};
      color: ${unsafeCSS(colors.textPrimary)};
      vertical-align: middle;
    }
    :host([block]) {
      display: block;
      width: 100%;
    }
    * {
      box-sizing: border-box;
    }
    button,
    input {
      font: inherit;
      color: inherit;
    }
    .trigger {
      width: 100%;
      min-width: 0;
      display: inline-flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 7px 11px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #30304d;
      background: ${unsafeCSS(colors.bgInput)};
      color: ${unsafeCSS(colors.textPrimary)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
      line-height: 1.3;
      text-align: left;
      cursor: pointer;
      transition:
        border-color 0.14s ease,
        background 0.14s ease,
        box-shadow 0.14s ease;
    }
    :host([compact]) .trigger {
      padding: 5px 10px;
      font-size: 12px;
      gap: 8px;
    }
    .trigger:hover:not(:disabled) {
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.bgCard)};
    }
    .trigger:focus-visible {
      outline: 2px solid ${unsafeCSS(colors.accentHover)};
      outline-offset: 2px;
      border-color: ${unsafeCSS(colors.accent)};
    }
    .trigger:disabled {
      opacity: 0.48;
      cursor: not-allowed;
    }
    .trigger-main {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      flex: 1;
    }
    .trigger-label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
      color: ${unsafeCSS(colors.textPrimary)};
      font-weight: 500;
    }
    .trigger-label.placeholder {
      color: ${unsafeCSS(colors.textSecondary)};
      font-weight: 400;
    }
    .trigger-chevron {
      flex: none;
      color: ${unsafeCSS(colors.textSecondary)};
      font-size: 11px;
      line-height: 1;
    }
    .backdrop {
      position: fixed;
      inset: 0;
      z-index: 1100;
      background: rgba(5, 5, 11, 0.76);
      backdrop-filter: blur(4px);
      display: grid;
      place-items: center;
      padding: 16px;
    }
    .dialog {
      width: min(520px, 100%);
      max-height: min(78vh, 620px);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px solid #35355a;
      border-radius: ${unsafeCSS(radii.lg)};
      box-shadow: ${unsafeCSS(shadows.elevated)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .popover {
      position: absolute;
      z-index: 60;
      top: calc(100% + 6px);
      left: 0;
      min-width: max(100%, 260px);
      max-width: min(460px, 92vw);
      max-height: min(65vh, 420px);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      background: ${unsafeCSS(colors.bgSurface)};
      border: 1px solid #35355a;
      border-radius: ${unsafeCSS(radii.lg)};
      box-shadow: ${unsafeCSS(shadows.elevated)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .panel-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 16px 12px;
      border-bottom: 1px solid #24243e;
    }
    .panel-title-wrap {
      min-width: 0;
      display: grid;
      gap: 3px;
    }
    .panel-title {
      margin: 0;
      font-size: ${unsafeCSS(fonts.sizeMd)};
      font-weight: 700;
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .panel-desc {
      margin: 0;
      font-size: 11px;
      color: ${unsafeCSS(colors.textSecondary)};
      line-height: 1.4;
    }
    .close-btn {
      flex: none;
      width: 28px;
      height: 28px;
      display: inline-grid;
      place-items: center;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #2d2d4a;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textSecondary)};
      cursor: pointer;
      padding: 0;
      font-size: 13px;
    }
    .close-btn:hover {
      color: ${unsafeCSS(colors.textPrimary)};
      border-color: ${unsafeCSS(colors.accent)};
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .close-btn:focus-visible {
      outline: 2px solid ${unsafeCSS(colors.accentHover)};
      outline-offset: 2px;
    }
    .controls {
      display: grid;
      gap: 8px;
      padding: 10px 14px;
      border-bottom: 1px solid #24243e;
      background: rgba(10, 10, 18, 0.45);
    }
    .search-wrap {
      position: relative;
      display: flex;
      align-items: center;
    }
    .search-input {
      width: 100%;
      padding: 8px 30px 8px 10px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid #323252;
      background: ${unsafeCSS(colors.bgInput)};
      color: ${unsafeCSS(colors.textPrimary)};
      font-size: 12px;
      outline: none;
    }
    .search-input::placeholder {
      color: ${unsafeCSS(colors.textSecondary)};
      opacity: 0.72;
    }
    .search-input:focus {
      border-color: ${unsafeCSS(colors.accent)};
      box-shadow: 0 0 0 2px rgba(99, 102, 241, 0.25);
    }
    .search-clear {
      position: absolute;
      right: 6px;
      border: 0;
      background: transparent;
      color: ${unsafeCSS(colors.textSecondary)};
      cursor: pointer;
      padding: 2px 5px;
      font-size: 12px;
    }
    .search-clear:hover {
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .pills {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 4px 10px;
      border-radius: 999px;
      border: 1px solid #323252;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textSecondary)};
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      transition:
        border-color 0.12s ease,
        background 0.12s ease,
        color 0.12s ease;
    }
    .pill:hover {
      color: ${unsafeCSS(colors.textPrimary)};
      border-color: ${unsafeCSS(colors.accent)};
    }
    .pill[aria-pressed='true'] {
      border-color: ${unsafeCSS(colors.accent)};
      background: rgba(99, 102, 241, 0.22);
      color: ${unsafeCSS(colors.textPrimary)};
    }
    .pill:focus-visible {
      outline: 2px solid ${unsafeCSS(colors.accentHover)};
      outline-offset: 2px;
    }
    .pill-count {
      font-size: 10px;
      color: ${unsafeCSS(colors.textSecondary)};
      font-variant-numeric: tabular-nums;
    }
    .pill[aria-pressed='true'] .pill-count {
      color: ${unsafeCSS(colors.accentHover)};
    }
    .listbox {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      padding: 8px;
      display: grid;
      gap: 4px;
      align-content: start;
      outline: none;
    }
    .group-label {
      padding: 8px 10px 4px;
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: ${unsafeCSS(colors.textSecondary)};
    }
    .option {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 9px 11px;
      border-radius: ${unsafeCSS(radii.md)};
      border: 1px solid transparent;
      background: transparent;
      color: ${unsafeCSS(colors.textPrimary)};
      text-align: left;
      cursor: pointer;
      transition:
        background 0.1s ease,
        border-color 0.1s ease;
    }
    .option:hover:not(:disabled),
    .option[data-active='true']:not(:disabled) {
      background: ${unsafeCSS(colors.bgCardHover)};
      border-color: rgba(129, 140, 248, 0.45);
    }
    .option[aria-selected='true'] {
      background: rgba(99, 102, 241, 0.18);
      border-color: rgba(99, 102, 241, 0.55);
    }
    .option[aria-selected='true'][data-active='true'] {
      background: rgba(99, 102, 241, 0.28);
      border-color: ${unsafeCSS(colors.accentHover)};
    }
    .option:disabled {
      opacity: 0.42;
      cursor: not-allowed;
    }
    .option-body {
      min-width: 0;
      flex: 1;
      display: grid;
      gap: 2px;
    }
    .option-label {
      font-size: 12px;
      font-weight: 600;
      color: ${unsafeCSS(colors.textPrimary)};
      overflow-wrap: anywhere;
    }
    .option-subtitle {
      font-size: 11px;
      color: ${unsafeCSS(colors.textSecondary)};
      overflow-wrap: anywhere;
    }
    .option-meta {
      flex: none;
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 1px 7px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 600;
      border: 1px solid #35355a;
      background: ${unsafeCSS(colors.bgCard)};
      color: ${unsafeCSS(colors.textSecondary)};
      white-space: nowrap;
    }
    .badge--accent {
      border-color: rgba(99, 102, 241, 0.48);
      background: rgba(99, 102, 241, 0.18);
      color: ${unsafeCSS(colors.accentHover)};
    }
    .badge--ok {
      border-color: rgba(0, 255, 136, 0.35);
      background: rgba(0, 255, 136, 0.1);
      color: ${unsafeCSS(colors.statusOk)};
    }
    .badge--warn {
      border-color: rgba(245, 158, 11, 0.48);
      background: rgba(245, 158, 11, 0.14);
      color: ${unsafeCSS(colors.lifecycleBusy)};
    }
    .badge--fail {
      border-color: rgba(255, 68, 68, 0.48);
      background: rgba(255, 68, 68, 0.14);
      color: ${unsafeCSS(colors.statusFail)};
    }
    .check {
      width: 16px;
      text-align: center;
      font-size: 13px;
      font-weight: 700;
      color: ${unsafeCSS(colors.accentHover)};
      flex: none;
    }
    .empty {
      padding: ${unsafeCSS(spacing.xxl)} ${unsafeCSS(spacing.lg)};
      text-align: center;
      color: ${unsafeCSS(colors.textSecondary)};
      font-size: 12px;
    }
    .footer-hint {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      padding: 8px 14px;
      border-top: 1px solid #24243e;
      font-size: 11px;
      color: ${unsafeCSS(colors.textSecondary)};
      background: rgba(10, 10, 18, 0.35);
    }
    @media (max-width: 600px) {
      .backdrop {
        padding: 10px;
      }
      .dialog {
        max-height: calc(100dvh - 20px);
      }
    }
  `;

  override connectedCallback(): void {
    super.connectedCallback();
    this.currentFilter = this.activeFilter || 'all';
    if (typeof MutationObserver !== 'undefined') {
      this.observer = new MutationObserver(() => this.requestUpdate());
      this.observer.observe(this, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
      });
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('click', this.onDocumentClick);
      document.addEventListener('keydown', this.onDocumentKeydown);
    }
  }

  override disconnectedCallback(): void {
    this.observer?.disconnect();
    if (typeof document !== 'undefined') {
      document.removeEventListener('click', this.onDocumentClick);
      document.removeEventListener('keydown', this.onDocumentKeydown);
    }
    super.disconnectedCallback();
  }

  formDisabledCallback(disabled: boolean): void {
    this.fieldsetDisabled = disabled;
  }

  protected override updated(changed: Map<PropertyKey, unknown>): void {
    if (changed.has('activeFilter') && !this.opened) {
      this.currentFilter = this.activeFilter || 'all';
    }
    if (this.internals) {
      this.internals.setFormValue(this.value);
    }
    if (typeof this.querySelectorAll === 'function') {
      for (const option of this.querySelectorAll('option')) {
        option.selected = option.value === this.value;
      }
    }
    if (this.isDisabled && this.opened) {
      this.opened = false;
    }
  }

  private get isDisabled(): boolean {
    return this.disabled || this.fieldsetDisabled;
  }

  /** Merges programmatic `.options` with any light-DOM `<option>` elements. */
  get resolvedOptions(): SleekPickerOption[] {
    if (this.options && this.options.length > 0) return this.options;
    if (typeof this.querySelectorAll !== 'function') return [];
    return [...this.querySelectorAll('option')].map((element) => ({
      value: element.value,
      label: normalizeOptionLabel(element.label || element.textContent || element.value),
      subtitle: element.dataset.subtitle || undefined,
      badge: element.dataset.badge || undefined,
      badgeTone: parseBadgeTone(element.dataset.badgeTone),
      group: element.dataset.group || undefined,
      filterKey: element.dataset.filter || undefined,
      keywords: element.dataset.keywords || undefined,
      disabled: element.disabled,
    }));
  }

  private get visibleOptions(): SleekPickerOption[] {
    return filterSleekPickerOptions(this.resolvedOptions, this.query, this.currentFilter);
  }

  public async openPicker(): Promise<void> {
    if (this.isDisabled) return;
    this.query = '';
    this.currentFilter = this.activeFilter || 'all';
    this.opened = true;
    this.activeIndex = resolveInitialActiveIndex(this.visibleOptions, this.value);
    await this.updateComplete;
    const focusTarget =
      this.renderRoot.querySelector<HTMLInputElement>('.search-input') ??
      this.renderRoot.querySelector<HTMLElement>('.listbox');
    focusTarget?.focus();
    this.scrollActiveOptionIntoView();
  }

  public closePicker(restoreFocus = true): void {
    if (!this.opened) return;
    this.opened = false;
    this.query = '';
    if (restoreFocus) {
      this.renderRoot.querySelector<HTMLButtonElement>('.trigger')?.focus();
    }
  }

  private selectOption(option: SleekPickerOption): void {
    if (option.disabled || this.isDisabled) return;
    const changed = this.value !== option.value;
    this.value = option.value;
    this.closePicker(true);
    if (!changed) return;
    this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    this.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    this.dispatchEvent(
      new CustomEvent<SleekSelectChangeDetail>('sleek-select-change', {
        detail: { value: option.value, option },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private onTriggerKeydown(event: KeyboardEvent): void {
    if (this.isDisabled) return;
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
      event.preventDefault();
      void this.openPicker();
    }
  }

  private onPanelKeydown(event: KeyboardEvent): void {
    const visible = this.visibleOptions;
    const result = handleSleekPickerKeydown(visible, this.activeIndex, event.key);
    if (!result.handled) return;
    event.preventDefault();
    event.stopPropagation();
    this.activeIndex = result.activeIndex;
    if (result.selectedOption) {
      this.selectOption(result.selectedOption);
      return;
    }
    if (result.close) {
      this.closePicker(true);
      return;
    }
    void this.updateComplete.then(() => this.scrollActiveOptionIntoView());
  }

  private scrollActiveOptionIntoView(): void {
    if (this.activeIndex < 0) return;
    const activeEl = this.renderRoot.querySelector<HTMLElement>(
      `[data-option-index="${this.activeIndex}"]`,
    );
    activeEl?.scrollIntoView?.({ block: 'nearest' });
  }

  private onFilterPillClick(pillId: string): void {
    this.currentFilter = pillId;
    this.activeIndex = resolveInitialActiveIndex(this.visibleOptions, this.value);
  }

  private onSearchInput(event: Event): void {
    event.stopPropagation();
    this.query = (event.target as HTMLInputElement).value;
    this.activeIndex = resolveInitialActiveIndex(this.visibleOptions, this.value);
  }

  private renderBadge(badge?: string, tone?: SleekPickerBadgeTone) {
    if (!badge) return nothing;
    const toneClass = tone && tone !== 'default' ? `badge--${tone}` : '';
    return html`<span class="badge ${toneClass}">${badge}</span>`;
  }

  private renderPanelContents(visible: SleekPickerOption[]) {
    const groups = groupSleekPickerOptions(visible);
    const indexByOption = new Map<SleekPickerOption, number>();
    visible.forEach((option, index) => indexByOption.set(option, index));
    const showControls = this.searchable || this.filterPills.length > 0;
    const activeDescendant =
      this.activeIndex >= 0 ? `${this.listboxId}-opt-${this.activeIndex}` : '';

    return html`
      ${this.mode === 'modal'
        ? html`<div class="panel-header">
            <div class="panel-title-wrap">
              <h3 class="panel-title">${this.heading}</h3>
              ${this.description ? html`<p class="panel-desc">${this.description}</p>` : nothing}
            </div>
            <button
              type="button"
              class="close-btn"
              aria-label="Close"
              @click=${() => this.closePicker(true)}
            >
              ✕
            </button>
          </div>`
        : nothing}
      ${showControls
        ? html`<div class="controls">
            ${this.searchable
              ? html`<div class="search-wrap">
                  <input
                    class="search-input"
                    type="text"
                    aria-label=${this.searchPlaceholder}
                    placeholder=${this.searchPlaceholder}
                    .value=${this.query}
                    @input=${(event: Event) => this.onSearchInput(event)}
                    @change=${(event: Event) => event.stopPropagation()}
                    @keydown=${(event: KeyboardEvent) => this.onPanelKeydown(event)}
                  />
                  ${this.query
                    ? html`<button
                        type="button"
                        class="search-clear"
                        aria-label="Clear search"
                        @click=${() => {
                          this.query = '';
                          this.activeIndex = resolveInitialActiveIndex(
                            this.visibleOptions,
                            this.value,
                          );
                          this.renderRoot.querySelector<HTMLInputElement>('.search-input')?.focus();
                        }}
                      >
                        ✕
                      </button>`
                    : nothing}
                </div>`
              : nothing}
            ${this.filterPills.length > 0
              ? html`<div class="pills" role="group" aria-label="Filter options">
                  ${this.filterPills.map(
                    (pill) => html`
                      <button
                        type="button"
                        class="pill"
                        data-filter-pill=${pill.id}
                        aria-pressed=${String(this.currentFilter === pill.id)}
                        @click=${() => this.onFilterPillClick(pill.id)}
                      >
                        <span>${pill.label}</span>
                        ${pill.count !== undefined
                          ? html`<span class="pill-count">${pill.count}</span>`
                          : nothing}
                      </button>
                    `,
                  )}
                </div>`
              : nothing}
          </div>`
        : nothing}
      <div
        id=${this.listboxId}
        class="listbox"
        role="listbox"
        tabindex=${this.searchable ? '-1' : '0'}
        aria-label=${this.ariaLabel || this.heading}
        aria-activedescendant=${activeDescendant}
        @keydown=${(event: KeyboardEvent) => this.onPanelKeydown(event)}
      >
        ${visible.length === 0
          ? html`<div class="empty">No matching options</div>`
          : groups.map(
              (group) => html`
                ${group.name ? html`<div class="group-label">${group.name}</div>` : nothing}
                ${group.options.map((option) => {
                  const optionIndex = indexByOption.get(option) ?? -1;
                  const isSelected = option.value === this.value;
                  const isActive = optionIndex === this.activeIndex;
                  return html`
                    <button
                      type="button"
                      id=${`${this.listboxId}-opt-${optionIndex}`}
                      class="option"
                      role="option"
                      tabindex="-1"
                      data-option-index=${optionIndex}
                      data-option-value=${option.value}
                      data-choice-value=${option.value}
                      data-choice-label=${option.label}
                      data-active=${String(isActive)}
                      aria-selected=${String(isSelected)}
                      ?disabled=${Boolean(option.disabled)}
                      @mouseenter=${() => {
                        if (!option.disabled) this.activeIndex = optionIndex;
                      }}
                      @click=${() => this.selectOption(option)}
                    >
                      <span class="option-body">
                        <span class="option-label">${option.label}</span>
                        ${option.subtitle
                          ? html`<span class="option-subtitle">${option.subtitle}</span>`
                          : nothing}
                      </span>
                      <span class="option-meta">
                        ${this.renderBadge(option.badge, option.badgeTone)}
                        <span class="check" aria-hidden="true">${isSelected ? '✓' : ''}</span>
                      </span>
                    </button>
                  `;
                })}
              `,
            )}
      </div>
      ${this.mode === 'modal'
        ? html`<div class="footer-hint">
            <span>↑↓ Navigate · Enter Select · Esc Close</span>
            <span>${visible.length} ${visible.length === 1 ? 'option' : 'options'}</span>
          </div>`
        : nothing}
    `;
  }

  override render() {
    const allOptions = this.resolvedOptions;
    const selected = resolveSelectedOption(allOptions, this.value);
    const visible = this.opened ? this.visibleOptions : [];
    const displayLabel = selected?.label || this.value || this.placeholder;
    const isPlaceholder = !selected && !this.value;

    return html`
      <button
        type="button"
        class="trigger"
        role="combobox"
        aria-haspopup=${this.mode === 'modal' ? 'dialog' : 'listbox'}
        aria-expanded=${String(this.opened)}
        aria-controls=${this.opened ? this.listboxId : ''}
        aria-label=${this.ariaLabel || this.heading}
        ?disabled=${this.isDisabled}
        @click=${() => {
          if (this.opened) this.closePicker(true);
          else void this.openPicker();
        }}
        @keydown=${(event: KeyboardEvent) => this.onTriggerKeydown(event)}
      >
        <span class="trigger-main">
          <span class="trigger-label ${isPlaceholder ? 'placeholder' : ''}">${displayLabel}</span>
          ${selected?.badge && !this.compact
            ? this.renderBadge(selected.badge, selected.badgeTone)
            : nothing}
        </span>
        <span class="trigger-chevron" aria-hidden="true">${this.opened ? '▴' : '▾'}</span>
      </button>
      ${this.opened
        ? this.mode === 'modal'
          ? html`<div
              class="backdrop"
              data-testid="sleek-select-backdrop"
              @click=${(event: Event) => {
                if (event.target === event.currentTarget) this.closePicker(true);
              }}
            >
              <section
                class="dialog"
                role="dialog"
                aria-modal="true"
                aria-label=${this.ariaLabel || this.heading}
                @keydown=${(event: KeyboardEvent) => {
                  if (event.key === 'Tab') this.trapDialogFocus(event);
                }}
              >
                ${this.renderPanelContents(visible)}
              </section>
            </div>`
          : html`<div class="popover" data-testid="sleek-select-popover">
              ${this.renderPanelContents(visible)}
            </div>`
        : nothing}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'sleek-select': SleekSelect;
  }
}
