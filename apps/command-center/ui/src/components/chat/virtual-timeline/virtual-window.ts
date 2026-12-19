import type { RowHeights } from './row-heights.js';

/** Rows `start` up to, not including, `end`. */
export interface RowWindow {
  start: number;
  end: number;
}

/** A mounted row, or the empty space that stands for the rows between two mounted ones. */
export type TimelineSlot =
  | { kind: 'row'; key: string; index: number }
  | { kind: 'space'; key: string; height: number };

/** Rows rendered beyond the viewport on each side, in pixels and in rows, whichever is less. */
export const OVERSCAN_PX = 600;
const OVERSCAN_ROWS = 12;

/** The rows to mount for a viewport that starts `top` pixels into the rows. */
export function rowWindow(
  heights: RowHeights,
  top: number,
  viewport: number,
  overscan = OVERSCAN_PX,
): RowWindow {
  if (!heights.count) return { start: 0, end: 0 };
  const first = heights.indexAt(Math.max(0, top));
  const last = heights.indexAt(Math.max(0, top + viewport));
  return {
    start: Math.max(heights.indexAt(Math.max(0, top - overscan)), first - OVERSCAN_ROWS, 0),
    end:
      Math.min(
        heights.indexAt(Math.max(0, top + viewport + overscan)),
        last + OVERSCAN_ROWS,
        heights.count - 1,
      ) + 1,
  };
}

/**
 * The window's rows and the pinned ones outside it, with spaces for everything left out. A space
 * is keyed by the row before it, so it keeps its element while rows around it change.
 */
export function timelineSlots(
  heights: RowHeights,
  window: RowWindow,
  pinned: Iterable<number>,
): TimelineSlot[] {
  const mounted = new Set<number>();
  for (let index = window.start; index < window.end; index += 1) mounted.add(index);
  for (const index of pinned) if (index >= 0 && index < heights.count) mounted.add(index);
  const slots: TimelineSlot[] = [];
  let next = 0;
  const space = (end: number) => {
    const height = heights.offset(end) - heights.offset(next);
    if (end > next) slots.push({ kind: 'space', key: `space:${next}`, height });
  };
  for (const index of [...mounted].sort((a, b) => a - b)) {
    space(index);
    slots.push({ kind: 'row', key: heights.key(index)!, index });
    next = index + 1;
  }
  space(heights.count);
  return slots;
}

/** Whether `mounted` already shows `wanted`. */
export function windowCovers(mounted: RowWindow, wanted: RowWindow): boolean {
  return mounted.start <= wanted.start && mounted.end >= wanted.end;
}
