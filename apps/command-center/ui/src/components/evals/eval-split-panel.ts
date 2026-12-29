// The list beside its detail on every Evals view: the shared inventory layout plus what each view
// would otherwise repeat, which is the narrow breakpoint, Escape, focus return and the panel header.
import {
  css,
  html,
  type LitElement,
  nothing,
  type ReactiveController,
  type TemplateResult,
  unsafeCSS,
} from 'lit';
import { keyed } from 'lit/directives/keyed.js';

import { colors, selectedItemDeclarations } from '../../styles/theme-tokens.js';
import { isClosingLayer } from '../../utils/closing-layer.js';
import { composedParent, deepQueryAll, isShown } from '../../utils/keyboard-focus.js';
import {
  inventoryShowsDetail,
  inventoryShowsList,
  renderWorkInventoryDetailClose,
  renderWorkInventoryLayout,
  workInventoryTableStyles,
} from '../shared/work-inventory-table.js';

/** Anything over the page that takes Escape for itself. */
const LAYERS =
  '[aria-modal="true"], dialog[open], [role="dialog"], [role="alertdialog"], .ml-backdrop';
const TEXT_ENTRY = 'textarea, input:not([type="checkbox"], [type="radio"], [type="button"])';

export interface EvalSplitOptions {
  /** Id of the row whose detail is open; empty shows the list alone. */
  selected: () => string;
  /** Clears the selection from the link. */
  close: () => void;
  /** True while the detail compares several rows and needs most of the page. */
  wide?: () => boolean;
  /** Brings a row into view, for a list that renders only the rows near its viewport. */
  reveal?: (id: string) => void;
  /** False while Escape would throw away unsaved input. */
  escapable?: () => boolean;
}

export interface EvalSplitContent {
  testId: string;
  /** Names the detail for assistive technology. */
  label: string;
  list: TemplateResult;
  detail: () => unknown;
  /** Runs shown in the detail, each with its own full page. */
  runIds?: readonly string[];
  /** Replaces the detail element when it changes, so it opens at its top. Defaults to the row. */
  detailKey?: string;
}

function isWithin(element: Element, ancestor: Element): boolean {
  for (let node: Element | null = element; node; node = composedParent(node))
    if (node === ancestor) return true;
  return false;
}

export class EvalSplitController implements ReactiveController {
  private media?: MediaQueryList;
  private narrow = false;
  private seen = '';
  /** A newly opened row that still has to be brought into view beside its detail. */
  private reveal = '';
  private escapes = false;

  constructor(
    private readonly host: LitElement,
    private readonly options: EvalSplitOptions,
  ) {
    host.addController(this);
  }

  hostConnected(): void {
    this.media = window.matchMedia('(max-width: 860px)');
    this.narrow = this.media.matches;
    this.media.addEventListener('change', this.onMedia);
    window.addEventListener('keydown', this.beforeKey, true);
    window.addEventListener('keydown', this.onKey);
  }

  hostDisconnected(): void {
    this.media?.removeEventListener('change', this.onMedia);
    window.removeEventListener('keydown', this.beforeKey, true);
    window.removeEventListener('keydown', this.onKey);
  }

  hostUpdate(): void {
    this.host.toggleAttribute('data-eval-wide', this.options.wide?.() ?? false);
  }

  hostUpdated(): void {
    const selected = this.options.selected();
    if (selected !== this.seen) {
      this.seen = selected;
      this.reveal = this.narrow ? '' : selected;
    }
    const row = this.reveal && this.row(this.reveal);
    if (!row) return;
    this.reveal = '';
    this.show(selected, row);
  }

  private show(id: string, row: HTMLElement): void {
    if (this.options.reveal) this.options.reveal(id);
    else row.scrollIntoView({ block: 'nearest' });
  }

  /** Closes the detail and gives the keyboard back to the row that opened it. */
  readonly close = (): void => {
    const id = this.options.selected();
    this.options.close();
    void this.host.updateComplete.then(() => {
      const row = this.row(id);
      // Focus alone may scroll the list, which has to come back where it was left.
      row?.focus({ preventScroll: true });
      if (!this.narrow && row) this.show(id, row);
    });
  };

  render(content: EvalSplitContent): TemplateResult {
    const selected = this.options.selected();
    const layout = { hasSelection: Boolean(selected), narrowViewport: this.narrow };
    const showDetail = inventoryShowsDetail(layout);
    return renderWorkInventoryLayout({
      testId: content.testId,
      list: content.list,
      showList: inventoryShowsList(layout),
      showDetail,
      detail: showDetail
        ? html`<section class="eval-split-detail" aria-label=${content.label}>
            <div class="eval-split-actions">
              ${renderWorkInventoryDetailClose({
                layout,
                testId: 'eval-split-close',
                onBack: this.close,
                onClose: this.close,
              })}
              ${content.runIds?.map(
                (runId) =>
                  html`<a
                    class="eval-full-link"
                    data-testid="eval-open-full"
                    href=${`#run/${encodeURIComponent(runId)}`}
                    >Open full ${content.runIds!.length > 1 ? `run ${runId.slice(0, 8)}` : 'view'}
                    ↗</a
                  >`,
              )}
            </div>
            <div class="eval-split-body">
              ${keyed(content.detailKey ?? selected, content.detail())}
            </div>
          </section>`
        : nothing,
    });
  }

  /** What opened this detail: its row, or a button that opens a panel of its own. */
  private row(id: string): HTMLElement | null {
    const name = CSS.escape(id);
    return this.host.renderRoot.querySelector<HTMLElement>(
      `[data-row-id="${name}"], [data-opens-detail="${name}"]`,
    );
  }

  private readonly onMedia = (): void => {
    this.narrow = this.media?.matches ?? false;
    this.host.requestUpdate();
  };

  // Decided before anything handles the key: a layer it closes is gone again by `onKey`.
  private readonly beforeKey = (event: KeyboardEvent): void => {
    this.escapes = event.key === 'Escape' && !event.shiftKey && this.takesEscape(event);
  };

  private readonly onKey = (event: KeyboardEvent): void => {
    if (!this.escapes || event.defaultPrevented) return;
    this.escapes = false;
    event.preventDefault();
    this.close();
  };

  private takesEscape(event: KeyboardEvent): boolean {
    if (!this.options.selected() || isClosingLayer()) return false;
    if (this.options.escapable && !this.options.escapable()) return false;
    const [target] = event.composedPath();
    if (target instanceof HTMLElement && (target.isContentEditable || target.matches(TEXT_ENTRY)))
      return false;
    const layout = this.host.renderRoot.querySelector('.work-inventory-layout');
    if (!layout || !isShown(layout)) return false;
    return !deepQueryAll(LAYERS).some((layer) => isShown(layer) && !isWithin(layout, layer));
  }
}

export const evalSplitStyles = [
  workInventoryTableStyles,
  css`
    :host > .work-inventory-layout {
      height: 100%;
      gap: 0;
      grid-template-rows: minmax(0, 1fr);
    }
    :host > .work-inventory-layout.split {
      grid-template-columns: var(--eval-split-columns, minmax(320px, 0.9fr) minmax(0, 1.1fr));
    }
    :host([data-eval-wide]) {
      --eval-split-columns: minmax(250px, 0.28fr) minmax(0, 1fr);
    }
    :host > .work-inventory-layout > .work-inventory-detail-slot {
      border-left: 1px solid ${unsafeCSS(colors.textMuted)}44;
    }
    .eval-split-detail {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-width: 0;
    }
    .eval-split-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 12px;
      border-bottom: 1px solid ${unsafeCSS(colors.textMuted)}33;
    }
    .eval-split-actions .work-inventory-back {
      margin: 0;
    }
    .eval-split-body {
      flex: 1;
      min-width: 0;
      min-height: 0;
    }
    .eval-full-link {
      font-size: 12px;
      color: color-mix(in srgb, ${unsafeCSS(colors.accentHover)} 62%, white);
    }
    .eval-full-link:hover {
      color: ${unsafeCSS(colors.textPrimary)};
    }
    :is(.work-inventory-back, .eval-full-link):focus-visible {
      outline: 2px solid ${unsafeCSS(colors.accent)};
      outline-offset: 2px;
    }
    /* The title button covers its card, so a press anywhere on the card opens it. */
    .eval-open-card {
      position: relative;
    }
    .eval-open-card:hover {
      background: ${unsafeCSS(colors.bgCardHover)};
    }
    .eval-open-card .case:hover,
    .eval-open-card .case[aria-expanded='true'] {
      background: transparent;
    }
    .eval-open-card .case::after {
      content: '';
      position: absolute;
      inset: 0;
    }
    run-tag-editor {
      margin: 6px 0;
    }
    .eval-open-card run-tag-editor {
      width: fit-content;
      max-width: 100%;
    }
    .eval-open-card :is(a, .eval-button, run-tag-editor) {
      position: relative;
      z-index: 1;
    }
    .eval-open-card.selected,
    .eval-open-card.selected:hover {
      ${unsafeCSS(selectedItemDeclarations)}
    }
    @media (max-width: 860px) {
      :host > .work-inventory-layout > .work-inventory-detail-slot {
        border-left: 0;
      }
      .work-inventory-back {
        min-height: 38px;
      }
    }
  `,
];
