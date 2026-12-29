// Renders only the rows of a long list that are near the viewport. Rows may differ in height: each
// is measured once shown, and what the reader looks at stays in place while others settle.
import { css, html, type LitElement, type ReactiveController, type TemplateResult } from 'lit';
import { repeat } from 'lit/directives/repeat.js';

import {
  type WindowedRow,
  windowIndexes,
  windowOffsets,
  windowRowAt,
} from './windowed-list-model.js';

/** How far beyond the viewport rows are kept ready, so a fast scroll does not outrun them. */
const OVERSCAN = 600;

export interface WindowedListOptions {
  /** Selector of the element that scrolls. */
  scroller: string;
  /** Selector of what sticks to the scroller's top and covers rows under it. */
  cover: string;
  /** Entries whose row stays rendered wherever it is, such as the one open beside the list. */
  kept: () => readonly string[];
}

export class WindowedListController<Row extends WindowedRow> implements ReactiveController {
  private rows: readonly Row[] = [];
  private indexOf = new Map<string, number>();
  private offsets: number[] = [0];
  private readonly heights = new Map<string, number>();
  private shown: number[] = [];
  /** The viewport over the list; negative above the list's top. */
  private top = 0;
  private height = 0;
  /** The first row in sight, and where it was inside the scroller. */
  private anchor?: { id: string; at: number };
  /** An entry to bring into view once the rows around it are measured. */
  private pending = '';
  /** The entry (`data-row-id`) with the keyboard as an update starts; it may land in another row. */
  private focused = '';
  private scroller?: HTMLElement;
  private observer?: ResizeObserver;
  private observed = new Set<Element>();
  private frame = 0;
  /** Width of the list, for a caller that lays out columns; 0 until it is on screen. */
  width = 0;

  constructor(
    private readonly host: LitElement,
    private readonly options: WindowedListOptions,
  ) {
    host.addController(this);
  }

  hostConnected(): void {
    this.observer = new ResizeObserver(() => this.schedule());
  }

  hostDisconnected(): void {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.observer?.disconnect();
    this.observed.clear();
    this.scroller?.removeEventListener('scroll', this.onScroll);
    this.scroller = undefined;
  }

  render(rows: readonly Row[], renderRow: (row: Row) => TemplateResult, testId: string) {
    if (rows !== this.rows) {
      this.rows = rows;
      this.indexOf = new Map(rows.flatMap(({ ids }, index) => ids.map((id) => [id, index])));
      this.offsets = windowOffsets(rows, this.heights);
    }
    this.shown = this.visible();
    return html`<div
      class="windowed-list"
      data-testid=${testId}
      data-rows=${rows.length}
      style=${`height:${this.offsets[rows.length]}px`}
    >
      ${repeat(
        this.shown,
        (index) => rows[index].key,
        (index) =>
          html`<div
            class="windowed-row"
            data-window-row=${rows[index].key}
            style=${`top:${this.offsets[index]}px`}
          >
            ${renderRow(rows[index])}
          </div>`,
      )}
    </div>`;
  }

  hostUpdate(): void {
    const active = this.active;
    this.focused = (active?.closest('.windowed-row') && active.dataset.rowId) || '';
  }

  hostUpdated(): void {
    const list = this.list;
    if (this.focused && !this.active)
      list
        ?.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(this.focused)}"]`)
        ?.focus({ preventScroll: true });
    this.follow(list?.closest<HTMLElement>(this.options.scroller) ?? undefined);
    if (!list || !this.scroller || !list.clientWidth) return;
    let changed = false;
    if (this.width !== list.clientWidth) {
      this.width = list.clientWidth;
      this.heights.clear();
      changed = true;
    }
    this.observe(list);
    for (const row of list.querySelectorAll<HTMLElement>(':scope > .windowed-row')) {
      const { windowRow } = row.dataset;
      if (!windowRow || this.heights.get(windowRow) === row.offsetHeight) continue;
      this.heights.set(windowRow, row.offsetHeight);
      changed = true;
    }
    if (changed) this.offsets = windowOffsets(this.rows, this.heights);
    this.hold(list, this.scroller);
    // The rows just measured moved the ones after them; this settles before the next paint.
    if (changed || this.outOfDate()) this.host.requestUpdate();
    else if (this.indexOf.has(this.pending)) {
      const id = this.pending;
      this.pending = '';
      if (!this.inView(id)) this.scrollTo(id);
    }
  }

  /** Scrolls to an entry unless it is in view, after the rows have their real heights. */
  readonly reveal = (id: string): void => {
    this.pending = id;
    this.host.requestUpdate();
  };

  /** Brings an entry's row right below what covers the list's top. */
  scrollTo(id: string): void {
    const { list, scroller } = this;
    const at = list && scroller && this.position(id, list, scroller);
    if (!list || !scroller || at === undefined || at === null) return;
    scroller.scrollTop = at - this.covered();
    this.look(list, scroller);
    // Rows above it are measured next; the asked for one is what has to stay.
    this.anchor = { id, at };
    this.host.requestUpdate();
  }

  /** The first entry of the row right below what covers the list's top. */
  get current(): string | undefined {
    return this.rows[windowRowAt(this.offsets, this.top + this.covered() + 1)]?.ids[0];
  }

  private get list(): HTMLElement | null {
    return this.host.renderRoot.querySelector<HTMLElement>('.windowed-list');
  }

  private get active(): HTMLElement | null {
    const root = this.host.renderRoot instanceof ShadowRoot ? this.host.renderRoot : document;
    return root.activeElement instanceof HTMLElement ? root.activeElement : null;
  }

  private covered(): number {
    return this.scroller?.querySelector<HTMLElement>(this.options.cover)?.offsetHeight ?? 0;
  }

  /** Where the list starts inside its scroller. */
  private origin(list: HTMLElement, scroller: HTMLElement): number {
    return (
      list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
    );
  }

  private visible(): number[] {
    // A row that holds the keyboard keeps it, however far the list is scrolled.
    const focused = this.active?.closest<HTMLElement>('[data-window-row]')?.dataset.windowRow;
    const kept = [this.focused, ...this.options.kept()].flatMap((id) => this.indexOf.get(id) ?? []);
    const at = focused ? this.rows.findIndex(({ key }) => key === focused) : -1;
    return windowIndexes(this.offsets, this.top - OVERSCAN, this.top + this.height + OVERSCAN, [
      ...kept,
      at,
    ]);
  }

  private inView(id: string): boolean {
    const index = this.indexOf.get(id);
    if (index === undefined) return false;
    return (
      this.offsets[index] >= this.top + this.covered() &&
      this.offsets[index + 1] <= this.top + this.height
    );
  }

  private outOfDate(): boolean {
    const next = this.visible();
    return next.length !== this.shown.length || next.some((index, at) => index !== this.shown[at]);
  }

  /** Where an entry's row stands inside the scroller. */
  private position(id: string, list: HTMLElement, scroller: HTMLElement): number | undefined {
    const index = this.indexOf.get(id);
    return index === undefined ? undefined : this.origin(list, scroller) + this.offsets[index];
  }

  /** Keeps what the reader looks at where it is when something above it changed its height. */
  private hold(list: HTMLElement, scroller: HTMLElement): void {
    const at = this.anchor && this.position(this.anchor.id, list, scroller);
    const moved = this.anchor && at !== undefined ? at - this.anchor.at : 0;
    if (Math.abs(moved) >= 1) {
      list.style.height = `${this.offsets[this.rows.length]}px`;
      scroller.scrollTop += moved;
    }
    this.look(list, scroller);
  }

  /** Reads the viewport, and the first row the reader sees once the list itself is scrolled. */
  private look(list: HTMLElement, scroller: HTMLElement): void {
    const origin = this.origin(list, scroller);
    this.top = scroller.scrollTop - origin;
    this.height = scroller.clientHeight;
    // A row under the cover may still grow and push the ones in sight, so it is not the one held.
    const index = windowRowAt(this.offsets, this.top + this.covered() + 1);
    const id = this.rows[index]?.ids[0];
    this.anchor =
      this.top > 0 && id !== undefined ? { id, at: origin + this.offsets[index] } : undefined;
  }

  private follow(scroller: HTMLElement | undefined): void {
    if (scroller === this.scroller) return;
    this.scroller?.removeEventListener('scroll', this.onScroll);
    this.scroller = scroller;
    scroller?.addEventListener('scroll', this.onScroll, { passive: true });
  }

  private observe(list: HTMLElement): void {
    const now = new Set<Element>([list, ...list.children]);
    if (this.scroller) now.add(this.scroller);
    for (const element of this.observed) if (!now.has(element)) this.observer?.unobserve(element);
    for (const element of now) if (!this.observed.has(element)) this.observer?.observe(element);
    this.observed = now;
  }

  private readonly onScroll = (): void => {
    const { list, scroller } = this;
    if (!list?.clientWidth || !scroller) return;
    const before = this.current;
    this.look(list, scroller);
    if (this.outOfDate() || before !== this.current) this.host.requestUpdate();
  };

  /** One update a frame, however many rows changed. */
  private schedule(): void {
    this.frame ||= requestAnimationFrame(() => {
      this.frame = 0;
      this.host.requestUpdate();
    });
  }
}

export const windowedListStyles = css`
  .windowed-list {
    position: relative;
    overflow-anchor: none;
  }
  .windowed-row {
    position: absolute;
    left: 0;
    right: 0;
    /* Keeps the margins of its content inside, so they count in its height. */
    display: flow-root;
  }
`;
