import type { NativeModeDisplayRow } from './display-mode.js';

/** The row that shows a journal sequence, and what must open before it can be seen. */
export interface NativeJumpTarget {
  /** Index into the display rows. */
  index: number;
  /** Key of the entry to point at: the sequence itself, or the nearest row before it. */
  entryKey: number;
  /** Work fold that hides the row while closed. */
  fold?: number;
  activityGroup?: number;
  quietTurn?: string;
}

/**
 * Finds the display row of a journal sequence in any density: inside an activity group, a quiet
 * turn or a closed fold too. Events without a row of their own, such as usage, resolve to the row
 * before them.
 */
export function resolveNativeJumpTarget(
  rows: readonly NativeModeDisplayRow[],
  sequence: number,
): NativeJumpTarget | undefined {
  let nearest: NativeJumpTarget | undefined;
  const offer = (candidate: NativeJumpTarget) => {
    if (candidate.entryKey > sequence) return false;
    // Hidden entries of a quiet turn come after the visible ones they precede.
    if (!nearest || candidate.entryKey >= nearest.entryKey) nearest = candidate;
    return candidate.entryKey === sequence;
  };
  for (const [index, row] of rows.entries()) {
    if (row.kind === 'work') continue;
    if (row.kind === 'entry') {
      const { fold } = row.row;
      if (offer({ index, entryKey: row.key, ...(fold !== undefined ? { fold } : {}) })) break;
      continue;
    }
    const within =
      row.kind === 'quiet-turn'
        ? { quietTurn: row.turnKey }
        : { activityGroup: row.key, ...(row.fold !== undefined ? { fold: row.fold } : {}) };
    if (row.entries.some((entry) => offer({ index, entryKey: entry.row.key, ...within }))) break;
  }
  return nearest;
}
