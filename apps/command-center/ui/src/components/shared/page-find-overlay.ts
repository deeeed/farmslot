// Find on page for screens without a search box of their own. It marks matches with the CSS Custom
// Highlight API and never edits the page's nodes, which Lit owns.
import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { customElement, query, state } from 'lit/decorators.js';

import { colors, fonts, radii, spacing } from '../../styles/theme-tokens.js';
import { composedParent, deepActiveElement, isShown } from '../../utils/keyboard-focus.js';

import {
  findBarKeyAction,
  type FindDirection,
  matchCountLabel,
  MAX_FIND_MATCHES,
  stepMatch,
  textMatchOffsets,
} from './page-find-overlay-model.js';

const ALL = 'farmslot-find';
const CURRENT = 'farmslot-find-current';
const SKIPPED = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'TEXTAREA', 'SELECT']);
const SEARCH_DELAY_MS = 80;

const canHighlight = (): boolean => typeof CSS !== 'undefined' && 'highlights' in CSS;

let highlightSheet: CSSStyleSheet | undefined;

/** `::highlight()` rules reach only their own tree, so each shadow root with a match adopts them. */
function adoptHighlightStyles(root: Document | ShadowRoot): void {
  highlightSheet ??= new CSSStyleSheet();
  if (!highlightSheet.cssRules.length) {
    highlightSheet.replaceSync(
      `::highlight(${ALL}) { background-color: rgb(250 204 21 / 0.8); color: #111; }
       ::highlight(${CURRENT}) { background-color: rgb(249 115 22 / 0.9); color: #111; }`,
    );
  }
  if (!root.adoptedStyleSheets.includes(highlightSheet)) {
    root.adoptedStyleSheets = [...root.adoptedStyleSheets, highlightSheet];
  }
}

/** Ranges over every shown `query` in `root`, through open shadow roots, in document order. */
function collectMatches(root: Node, query: string, found: Range[]): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node instanceof Element && (SKIPPED.has(node.tagName) || node instanceof PageFindOverlay)
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT,
  });
  for (let node = walker.nextNode(); node && found.length < MAX_FIND_MATCHES; ) {
    if (node instanceof Element) {
      if (node.shadowRoot) collectMatches(node.shadowRoot, query, found);
    } else {
      const offsets = textMatchOffsets(node.nodeValue ?? '', query);
      if (offsets.length && node.parentElement && isShown(node.parentElement)) {
        for (const offset of offsets.slice(0, MAX_FIND_MATCHES - found.length)) {
          const range = new Range();
          range.setStart(node, offset);
          range.setEnd(node, offset + query.length);
          found.push(range);
        }
      }
    }
    node = walker.nextNode();
  }
}

/** Scrolls each scrolling box around `range` until the match sits in view. */
function scrollRangeIntoView(range: Range): void {
  for (
    let box: Element | null = range.startContainer.parentElement;
    box;
    box = composedParent(box)
  ) {
    if (box.scrollHeight <= box.clientHeight + 1) continue;
    if (!/auto|scroll|overlay/.test(getComputedStyle(box).overflowY)) continue;
    const match = range.getBoundingClientRect();
    const frame = box.getBoundingClientRect();
    if (match.top < frame.top || match.bottom > frame.bottom) {
      box.scrollTop += match.top - frame.top - frame.height / 2;
    }
  }
  const match = range.getBoundingClientRect();
  if (match.top < 0 || match.bottom > innerHeight) scrollBy(0, match.top - innerHeight / 2);
}

@customElement('page-find-overlay')
export class PageFindOverlay extends LitElement {
  @state() private open = false;
  @state() private query = '';
  @state() private index = -1;
  @state() private count = 0;
  @query('input') private input?: HTMLInputElement;
  private ranges: Range[] = [];
  private returnFocus?: WeakRef<HTMLElement>;
  /** The page selection showing the current match where highlights are unsupported. */
  private shownSelection?: Range;
  private searchTimer?: ReturnType<typeof setTimeout>;
  private readonly onRouteChange = () => this.close(false);

  static styles = css`
    :host {
      position: fixed;
      top: ${unsafeCSS(spacing.md)};
      right: ${unsafeCSS(spacing.xl)};
      z-index: 2147483000;
    }
    .bar {
      display: flex;
      align-items: center;
      gap: ${unsafeCSS(spacing.sm)};
      padding: ${unsafeCSS(spacing.sm)};
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: ${unsafeCSS(radii.md)};
      background: ${unsafeCSS(colors.bgCard)};
      box-shadow: 0 6px 24px rgba(0, 0, 0, 0.45);
      color: ${unsafeCSS(colors.textPrimary)};
      font-family: ${unsafeCSS(fonts.mono)};
      font-size: ${unsafeCSS(fonts.sizeSm)};
    }
    input {
      width: 200px;
      padding: 4px 6px;
      border: 1px solid ${unsafeCSS(colors.bgCardHover)};
      border-radius: ${unsafeCSS(radii.sm)};
      background: ${unsafeCSS(colors.bgSurface)};
      color: inherit;
      font: inherit;
    }
    input:focus-visible,
    button:focus-visible {
      outline: 1px solid ${unsafeCSS(colors.accent)};
      outline-offset: 1px;
    }
    .count {
      min-width: 72px;
      color: ${unsafeCSS(colors.textMuted)};
      text-align: right;
      white-space: nowrap;
    }
    button {
      width: 24px;
      height: 24px;
      padding: 0;
      border: 1px solid transparent;
      border-radius: ${unsafeCSS(radii.sm)};
      background: transparent;
      color: ${unsafeCSS(colors.textSecondary)};
      font: inherit;
      cursor: pointer;
    }
    button:hover:not(:disabled) {
      background: ${unsafeCSS(colors.bgCardHover)};
      color: ${unsafeCSS(colors.textPrimary)};
    }
    button:disabled {
      opacity: 0.4;
      cursor: default;
    }
  `;

  get isOpen(): boolean {
    return this.open;
  }

  /** Whether the keyboard is in the bar. */
  get hasKeyboard(): boolean {
    return Boolean(this.shadowRoot?.activeElement);
  }

  /** Opens the bar, or takes the keyboard back to it, with its last query selected. */
  async show(): Promise<void> {
    if (!this.open) {
      const active = deepActiveElement();
      this.returnFocus = active ? new WeakRef(active) : undefined;
      this.open = true;
      window.addEventListener('hashchange', this.onRouteChange);
    }
    await this.updateComplete;
    this.input?.focus();
    this.input?.select();
    if (this.query && !this.ranges.length) this.search();
  }

  /** Moves to the next or previous match, opening the bar first when it is closed. */
  step(direction: FindDirection): void {
    if (!this.open) {
      void this.show();
      return;
    }
    // A query typed before its search ran starts from the end the key points to. A live page
    // re-renders under its marks, or adds new ones after none: find again from about the same place.
    const index = this.searchPending ? -1 : this.index;
    if (this.searchPending || this.isStale()) this.search(false);
    this.select(stepMatch(Math.min(index, this.count - 1), this.count, direction));
  }

  /** Closes the bar, clears every mark and, unless the page moved on, gives focus back. */
  close(restoreFocus = true): void {
    if (!this.open) return;
    clearTimeout(this.searchTimer);
    this.searchTimer = undefined;
    window.removeEventListener('hashchange', this.onRouteChange);
    this.clearMatches();
    this.open = false;
    const target = this.returnFocus?.deref();
    this.returnFocus = undefined;
    if (restoreFocus && target?.isConnected) target.focus({ preventScroll: true });
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.close(false);
  }

  private clearMatches(): void {
    this.ranges = [];
    this.index = -1;
    this.count = 0;
    if (canHighlight()) {
      CSS.highlights.delete(ALL);
      CSS.highlights.delete(CURRENT);
    }
    this.clearShownSelection();
  }

  /** Clears the fallback selection, unless the operator has since selected something else. */
  private clearShownSelection(): void {
    const shown = this.shownSelection;
    this.shownSelection = undefined;
    const selection = getSelection();
    if (!shown || !selection?.rangeCount) return;
    const current = selection.getRangeAt(0);
    const same =
      current.startContainer === shown.startContainer &&
      current.startOffset === shown.startOffset &&
      current.endContainer === shown.endContainer &&
      current.endOffset === shown.endOffset;
    if (same) selection.removeAllRanges();
  }

  private get searchPending(): boolean {
    return this.searchTimer !== undefined;
  }

  private isStale(): boolean {
    const query = this.query.toLowerCase();
    if (query && this.count === 0) return true;
    return this.ranges.some(
      (range) => !range.startContainer.isConnected || range.toString().toLowerCase() !== query,
    );
  }

  /** Marks every match, and shows the first unless the caller picks one. */
  private search(selectFirst = true): void {
    clearTimeout(this.searchTimer);
    this.searchTimer = undefined;
    this.clearMatches();
    if (!this.query) return;
    const found: Range[] = [];
    collectMatches(document.body, this.query, found);
    this.ranges = found;
    this.count = found.length;
    if (canHighlight()) {
      for (const root of new Set(found.map((range) => range.startContainer.getRootNode()))) {
        if (root instanceof ShadowRoot || root instanceof Document) adoptHighlightStyles(root);
      }
      CSS.highlights.set(ALL, new Highlight(...found));
    }
    if (selectFirst) this.select(stepMatch(-1, this.count, 1));
  }

  private select(index: number): void {
    this.index = index;
    const range = this.ranges[index];
    if (!range) return;
    if (canHighlight()) {
      CSS.highlights.set(CURRENT, new Highlight(range));
    } else {
      // Without highlights, the page's own selection shows the match; the bar keeps the keyboard.
      this.clearShownSelection();
      getSelection()?.removeAllRanges();
      getSelection()?.addRange(range);
      this.shownSelection = range.cloneRange();
    }
    scrollRangeIntoView(range);
  }

  private onInput(event: Event): void {
    this.query = (event.target as HTMLInputElement).value;
    clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => this.search(), SEARCH_DELAY_MS);
  }

  /** Esc from anywhere in the bar; Enter from its field, since a focused button has its own. */
  private onKeyDown(event: KeyboardEvent): void {
    const action = findBarKeyAction(event);
    if (!action || (action !== 'close' && event.target !== this.input)) return;
    event.preventDefault();
    // Esc closes the bar only, not the drawer or dialog around the page.
    event.stopPropagation();
    if (action === 'close') this.close();
    else this.step(action === 'next' ? 1 : -1);
  }

  render() {
    if (!this.open) return nothing;
    const keepFocus = (event: Event) => event.preventDefault();
    return html`<div
      class="bar"
      role="search"
      data-testid="page-find-overlay"
      @keydown=${this.onKeyDown}
    >
      <input
        type="text"
        aria-label="Find on page"
        placeholder="Find on page"
        spellcheck="false"
        autocomplete="off"
        data-testid="page-find-input"
        .value=${this.query}
        @input=${this.onInput}
      />
      <span class="count" aria-live="polite" data-testid="page-find-count"
        >${matchCountLabel(this.query, this.index, this.count)}</span
      >
      <button
        type="button"
        aria-label="Previous match"
        title="Previous match (Shift+Enter)"
        data-testid="page-find-previous"
        ?disabled=${this.count === 0}
        @pointerdown=${keepFocus}
        @click=${() => this.step(-1)}
      >
        ↑
      </button>
      <button
        type="button"
        aria-label="Next match"
        title="Next match (Enter)"
        data-testid="page-find-next"
        ?disabled=${this.count === 0}
        @pointerdown=${keepFocus}
        @click=${() => this.step(1)}
      >
        ↓
      </button>
      <button
        type="button"
        aria-label="Close find"
        title="Close (Esc)"
        data-testid="page-find-close"
        @click=${() => this.close()}
      >
        ×
      </button>
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'page-find-overlay': PageFindOverlay;
  }
}
