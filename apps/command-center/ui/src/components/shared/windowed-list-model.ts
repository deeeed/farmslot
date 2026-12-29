// Where the rows of a long list stand, from the heights measured so far and an estimate for the rest.

export interface WindowedRow {
  key: string;
  /** What the row shows, a folded group's hidden entries included. */
  ids: readonly string[];
  /** Height until the row is measured. */
  estimate: number;
}

/** The top of every row, and the height of all of them last. */
export function windowOffsets(
  rows: readonly WindowedRow[],
  heights: ReadonlyMap<string, number>,
): number[] {
  const offsets = [0];
  for (const { key, estimate } of rows)
    offsets.push(offsets[offsets.length - 1] + (heights.get(key) ?? estimate));
  return offsets;
}

/** The row at `y`; the first or last one for a position outside the list. */
export function windowRowAt(offsets: readonly number[], y: number): number {
  let low = 0;
  let high = Math.max(0, offsets.length - 2);
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (offsets[middle] <= y) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** The rows between two positions, and the kept ones wherever they stand, in list order. */
export function windowIndexes(
  offsets: readonly number[],
  top: number,
  bottom: number,
  kept: readonly number[] = [],
): number[] {
  const count = offsets.length - 1;
  if (count < 1) return [];
  const first = windowRowAt(offsets, top);
  const last = windowRowAt(offsets, bottom);
  const shown = Array.from({ length: last - first + 1 }, (_, index) => first + index);
  const outside = kept.filter((index) => index >= 0 && index < count && !shown.includes(index));
  return [...new Set([...shown, ...outside])].sort((a, b) => a - b);
}
