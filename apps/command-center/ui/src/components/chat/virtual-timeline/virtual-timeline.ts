import { html, nothing } from 'lit';
import { AsyncDirective } from 'lit/async-directive.js';
import { type ChildPart, directive } from 'lit/directive.js';
import { repeat } from 'lit/directives/repeat.js';

import { RowHeights } from './row-heights.js';
import { ROW_KEY_ATTRIBUTE, TimelinePins } from './timeline-pins.js';
import {
  OVERSCAN_PX,
  type RowWindow,
  rowWindow,
  type TimelineSlot,
  timelineSlots,
  windowCovers,
} from './virtual-window.js';

/** A row and where its top edge sits, in pixels below the top of the viewport. */
interface RowAnchor {
  key: string;
  top: number;
}

export interface VirtualTimelineHandle {
  /** Mounts the row and scrolls its top edge near the top of the viewport. */
  scrollToRow(key: string): void;
  scrollToStart(): void;
}

export interface VirtualTimelineOptions<T> {
  /** The conversation shown; another one starts with no known heights. */
  scope: string;
  rows: readonly T[];
  rowKey(row: T): string;
  /** Rows of one kind share an estimated height until each is measured. */
  rowKind(row: T): string;
  renderRow(row: T): unknown;
  scroller(): HTMLElement | null;
  /** The view keeps its end in sight. */
  following(): boolean;
  /** Where the reader was in rows this directive did not render itself. */
  initialAnchors(): readonly RowAnchor[];
  onHandle(handle: VirtualTimelineHandle | undefined): void;
}

const UNKNOWN_VIEWPORT_PX = 900;
/** Measuring new rows can call for others; estimates converge well within this many passes. */
const MAX_PASSES = 6;

/**
 * Renders only the rows near the viewport. It re-renders itself on scroll, without the view that
 * holds it, and keeps the row the reader looks at in place when anything above it changes: older
 * history arriving, an estimate replaced by a measurement, a diagram laid out late.
 */
export class VirtualTimeline<T> extends AsyncDirective {
  private options?: VirtualTimelineOptions<T>;
  private readonly heights = new RowHeights();
  private readonly pins = new TimelinePins();
  private window: RowWindow = { start: 0, end: 0 };
  /** The rows the reader sees and where, the one to keep in place first. */
  private anchors: readonly RowAnchor[] = [];
  /** Scroll position `anchors` were read at; any other one is the reader's own scrolling. */
  private anchoredAt = 0;
  private container: HTMLElement | null = null;
  private listening: HTMLElement | null = null;
  private resized?: ResizeObserver;
  private readonly observed = new Set<Element>();
  private settling = false;

  private readonly handle: VirtualTimelineHandle = {
    scrollToRow: (key) => {
      if (this.heights.indexOf(key) === undefined) return;
      const anchors = [{ key, top: Math.round(this.viewport() * 0.15) }];
      this.commit(this.windowAround(anchors, false));
      this.settle(anchors, false);
    },
    scrollToStart: () => {
      const scroller = this.options?.scroller();
      if (!scroller) return;
      scroller.scrollTop = 0;
      this.scrolled();
    },
  };

  render(_options: VirtualTimelineOptions<T>): unknown {
    return nothing;
  }

  override update(_part: ChildPart, [options]: [VirtualTimelineOptions<T>]): unknown {
    const changedScope = this.options?.scope !== options.scope;
    if (changedScope) {
      this.heights.clear();
      this.pins.clear();
      this.container = null;
      options.onHandle(this.handle);
    }
    this.options = options;
    const anchors = this.container ? this.keepPlace() : options.initialAnchors();
    this.heights.setRows(options.rows.map(options.rowKey), options.rows.map(options.rowKind));
    this.window = this.windowAround(anchors, options.following());
    if (!this.settling) {
      this.settling = true;
      // The new rows are in the document once the surrounding render finished.
      queueMicrotask(() => {
        this.settling = false;
        if (this.isConnected) this.settle(anchors, true);
      });
    }
    return this.template();
  }

  protected override disconnected(): void {
    this.stop();
    this.options?.onHandle(undefined);
  }

  protected override reconnected(): void {
    this.options?.onHandle(this.handle);
    queueMicrotask(() => this.isConnected && this.settle(this.anchors, true));
  }

  private stop(): void {
    this.listening?.removeEventListener('scroll', this.scrolled);
    this.listening = null;
    this.resized?.disconnect();
    this.resized = undefined;
    this.observed.clear();
  }

  private template() {
    const slots = timelineSlots(
      this.heights,
      this.window,
      this.pins.indexes(this.container, this.heights),
    );
    const touch = (event: Event) => this.pins.touch(event);
    return html`<div
      class="virtual-rows"
      data-testid="native-virtual-rows"
      @input=${touch}
      @change=${touch}
      @click=${touch}
      @toggle=${{ handleEvent: touch, capture: true }}
    >
      ${repeat(
        slots,
        (slot) => slot.key,
        (slot) => this.renderSlot(slot),
      )}
    </div>`;
  }

  private renderSlot(slot: TimelineSlot) {
    if (slot.kind === 'space')
      return html`<div aria-hidden="true" style=${`height:${slot.height}px`}></div>`;
    const { rows, renderRow } = this.options!;
    return html`<div style="display:flow-root" data-row-key=${slot.key}>
      ${renderRow(rows[slot.index]!)}
    </div>`;
  }

  private commit(window: RowWindow): void {
    this.window = window;
    this.setValue(this.template());
  }

  private viewport(): number {
    return this.options?.scroller()?.clientHeight || UNKNOWN_VIEWPORT_PX;
  }

  /** The window for a reader at `anchors`, at the end, or at the start when neither is known. */
  private windowAround(anchors: readonly RowAnchor[], atEnd: boolean): RowWindow {
    const viewport = this.viewport();
    if (atEnd) return rowWindow(this.heights, this.heights.total - viewport, viewport);
    for (const { key, top } of anchors) {
      const index = this.heights.indexOf(key);
      if (index !== undefined)
        return rowWindow(this.heights, this.heights.offset(index) - top, viewport);
    }
    return rowWindow(this.heights, this.heights.offset(this.window.start), viewport);
  }

  private mountedRows(): HTMLElement[] {
    return this.container
      ? [...this.container.querySelectorAll<HTMLElement>(`:scope > [${ROW_KEY_ATTRIBUTE}]`)]
      : [];
  }

  /** The rows that reach into the viewport, from the top. */
  private capture(): RowAnchor[] {
    const scroller = this.options?.scroller();
    if (!scroller) return [];
    const edge = scroller.getBoundingClientRect().top;
    return this.mountedRows().flatMap((row) => {
      const box = row.getBoundingClientRect();
      const visible = box.bottom > edge + 1 && box.top < edge + scroller.clientHeight;
      return visible ? [{ key: row.dataset.rowKey!, top: box.top - edge }] : [];
    });
  }

  /**
   * Content laid out late, such as Markdown, moves the rows below it without any scrolling. Puts
   * them back first, so a later reading of the viewport does not take the moved place for the
   * reader's own.
   */
  private keepPlace(): readonly RowAnchor[] {
    const scroller = this.options?.scroller();
    if (!scroller?.clientHeight) return this.anchors;
    if (this.options!.following()) return this.capture();
    const scrolled = scroller.scrollTop - this.anchoredAt;
    this.restore(
      scroller,
      this.anchors.map(({ key, top }) => ({ key, top: top - scrolled })),
    );
    // Nothing was scrolled: a row jumped to stays the one to keep.
    if (Math.abs(scrolled) >= 1 || !this.anchors.length) this.anchors = this.capture();
    this.anchoredAt = scroller.scrollTop;
    return this.anchors;
  }

  private visibleWindow(scroller: HTMLElement, overscan?: number): RowWindow {
    const top = scroller.getBoundingClientRect().top - this.container!.getBoundingClientRect().top;
    return rowWindow(this.heights, top, scroller.clientHeight, overscan);
  }

  /** Measures what was mounted, puts the reader back where they were, and fills what is missing. */
  private settle(anchors: readonly RowAnchor[], mayFollow: boolean): void {
    const scroller = this.options?.scroller();
    this.container = scroller?.querySelector<HTMLElement>('.virtual-rows') ?? null;
    if (!scroller || !this.container) return;
    this.listen(scroller);
    if (!scroller.clientHeight) {
      // Hidden behind a subagent's timeline: every row measures 0, and nobody reads here. The
      // observer comes back once it shows again, and the anchors still say where the reader was.
      this.observe();
      return;
    }
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      this.measure();
      if (mayFollow && this.options!.following()) scroller.scrollTop = scroller.scrollHeight;
      else this.restore(scroller, anchors);
      const wanted = this.visibleWindow(scroller);
      if (windowCovers(this.window, wanted)) break;
      this.commit(wanted);
    }
    this.observe();
    const visible = this.capture();
    const kept = visible.find(({ key }) => anchors.some((anchor) => anchor.key === key));
    this.anchors = kept ? [kept, ...visible.filter((row) => row !== kept)] : visible;
    this.anchoredAt = scroller.scrollTop;
  }

  /** Puts the first of `anchors` that is still shown back where it was. */
  private restore(scroller: HTMLElement, anchors: readonly RowAnchor[]): void {
    const rows = new Map(this.mountedRows().map((row) => [row.dataset.rowKey!, row]));
    const anchor = anchors.find(({ key }) => rows.has(key));
    if (!anchor) return;
    const top = rows.get(anchor.key)!.getBoundingClientRect().top;
    const moved = top - scroller.getBoundingClientRect().top - anchor.top;
    if (Math.abs(moved) >= 0.5) scroller.scrollTop += moved;
  }

  private measure(): void {
    for (const row of this.mountedRows())
      this.heights.measure(row.dataset.rowKey!, row.getBoundingClientRect().height);
  }

  private listen(scroller: HTMLElement): void {
    if (this.listening === scroller) return;
    this.stop();
    this.listening = scroller;
    // The browser's own anchoring would correct the same movement twice.
    scroller.style.setProperty('overflow-anchor', 'none');
    scroller.addEventListener('scroll', this.scrolled, { passive: true });
    this.resized = new ResizeObserver(() => {
      if (this.isConnected) this.settle(this.anchors, true);
    });
  }

  private observe(): void {
    const rows = new Set<Element>(this.mountedRows());
    for (const row of this.observed) {
      if (rows.has(row)) continue;
      this.resized?.unobserve(row);
      this.observed.delete(row);
    }
    for (const row of rows) {
      if (this.observed.has(row)) continue;
      this.resized?.observe(row);
      this.observed.add(row);
    }
  }

  private readonly scrolled = (): void => {
    const scroller = this.listening;
    if (!scroller?.clientHeight || !this.container?.isConnected) return;
    const anchors = this.keepPlace();
    // Half the overscan is left as slack, so a short scroll renders nothing.
    if (windowCovers(this.window, this.visibleWindow(scroller, OVERSCAN_PX / 2))) return;
    this.commit(this.visibleWindow(scroller));
    this.settle(anchors, false);
  };
}

/** Lit infers no row type through `directive`, so the call is typed here. */
const virtualTimelineDirective = directive(VirtualTimeline);
export function virtualTimeline<T>(options: VirtualTimelineOptions<T>) {
  return virtualTimelineDirective(options);
}
