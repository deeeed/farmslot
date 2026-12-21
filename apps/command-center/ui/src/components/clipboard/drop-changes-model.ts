import type {
  DropCompareOmission,
  DropCompareParams,
  DropDiffHunk,
  DropDiffLine,
  DropItem,
} from '@farmslot/protocol';

/** The exact pair to compare, or nothing when the gateway keeps no earlier revision. */
export function dropComparePair(drop: DropItem | undefined): DropCompareParams | undefined {
  if (!drop?.artifact || !drop.previous) return undefined;
  return {
    id: drop.id,
    baseSha256: drop.previous.sha256,
    headSha256: drop.artifact.sha256,
  };
}

export const dropPairKey = (pair: DropCompareParams | undefined) =>
  pair ? `${pair.id}:${pair.baseSha256}:${pair.headSha256}` : '';

export interface NumberedDiffLine extends DropDiffLine {
  base?: number;
  head?: number;
}

/** A hunk's lines with the line number each has in either revision. */
export function numberedLines(hunk: DropDiffHunk): NumberedDiffLine[] {
  let base = hunk.baseStart;
  let head = hunk.headStart;
  return hunk.lines.map((line) => ({
    // A changed line ending is otherwise two lines that look the same.
    kind: line.kind,
    text: line.text.replace(/\r$/, '␍'),
    ...(line.kind === 'context' || line.kind === 'remove' ? { base: base++ } : {}),
    ...(line.kind === 'context' || line.kind === 'add' ? { head: head++ } : {}),
  }));
}

export function hunkCounts(hunks: readonly DropDiffHunk[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const { lines } of hunks)
    for (const { kind } of lines) {
      if (kind === 'add') added++;
      else if (kind === 'remove') removed++;
    }
  return { added, removed };
}

const OMISSIONS: Readonly<Record<DropCompareOmission, string>> = {
  'revision-bytes': 'One of the revisions is too large to compare.',
  'revision-lines': 'One of the revisions has too many lines to compare.',
  edits: 'Too many lines changed to list them.',
  'hunk-bytes': 'The changed lines are too long to list.',
  'not-utf8': 'One of the revisions is not UTF-8 text.',
};

const REFUSALS = new Set(['DROP_REVISION_STALE', 'DROP_REVISION_CORRUPT', 'NOT_FOUND']);

/** The gateway no longer vouches for this pair, so a comparison held from before is not shown. */
export const comparisonRefused = (error: { code: string } | undefined) =>
  Boolean(error && REFUSALS.has(error.code));

export const omissionText = (reason: DropCompareOmission) =>
  OMISSIONS[reason] ?? 'These revisions are too large to compare.';
