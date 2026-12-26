import type { FileDiffMetadata, SelectedLineRange } from '@pierre/diffs';

import type { DiffReviewNote } from './diff-review-nav-model.js';

interface DiffRow {
  /** 1-based line in the old file, on removed and unchanged lines. */
  old?: number;
  /** 1-based line in the new file, on added and unchanged lines. */
  new?: number;
  /** The row a side-by-side view shows it on, where a removed and an added line share one. */
  split: number;
  text: string;
}

/** Every line of the diff in patch order, which is the order a unified view shows them in. */
function diffRows(file: FileDiffMetadata): DiffRow[] {
  const rows: DiffRow[] = [];
  const text = (sign: string, line: string | undefined) =>
    `${sign}${(line ?? '').replace(/\r?\n$/, '')}`;
  let split = 0;
  for (const hunk of file.hunks) {
    const oldAt = (index: number) => hunk.deletionStart + index - hunk.deletionLineIndex;
    const newAt = (index: number) => hunk.additionStart + index - hunk.additionLineIndex;
    for (const block of hunk.hunkContent) {
      const { deletionLineIndex: removed, additionLineIndex: added } = block;
      if (block.type === 'context') {
        for (let i = 0; i < block.lines; i += 1) {
          const line = text(' ', file.additionLines[added + i]);
          rows.push({
            old: oldAt(removed + i),
            new: newAt(added + i),
            split: split + i,
            text: line,
          });
        }
        split += block.lines;
        continue;
      }
      for (let i = 0; i < block.deletions; i += 1) {
        const line = text('-', file.deletionLines[removed + i]);
        rows.push({ old: oldAt(removed + i), split: split + i, text: line });
      }
      for (let i = 0; i < block.additions; i += 1) {
        const line = text('+', file.additionLines[added + i]);
        rows.push({ new: newAt(added + i), split: split + i, text: line });
      }
      split += Math.max(block.deletions, block.additions);
    }
  }
  return rows;
}

/**
 * What a line selection covers, as the view highlights it: patch lines with their signs, numbered
 * as in the new file unless every one of them was removed.
 */
export function selectedDiffLines(
  file: FileDiffMetadata,
  range: SelectedLineRange,
  diffStyle: 'unified' | 'split',
): Omit<DiffReviewNote, 'filename' | 'note'> | null {
  const rows = diffRows(file);
  const indexOf = (line: number, side: SelectedLineRange['side']) =>
    rows.findIndex((row) => (side === 'deletions' ? row.old : row.new) === line);
  const ends = [
    indexOf(range.start, range.side),
    indexOf(range.end, range.endSide ?? range.side),
  ].sort((a, b) => a - b);
  const [first, last] = [rows[ends[0]!], rows[ends[1]!]];
  if (!first || !last) return null;
  const [top, bottom] = [Math.min(first.split, last.split), Math.max(first.split, last.split)];
  const covered =
    diffStyle === 'split'
      ? rows.filter((row) => row.split >= top && row.split <= bottom)
      : rows.slice(ends[0], ends[1]! + 1);
  const added = covered.flatMap((row) => row.new ?? []);
  const lines = added.length ? added : covered.flatMap((row) => row.old ?? []);
  return {
    lineNumber: lines[0]!,
    endLineNumber: lines.at(-1)!,
    ...(added.length ? {} : { removed: true }),
    code: covered.map((row) => row.text).join('\n'),
  };
}
