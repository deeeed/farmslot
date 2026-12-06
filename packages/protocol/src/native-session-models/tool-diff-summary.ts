import { nativeToolDiffText } from '../client-cache/index.js';
import type { NativeToolDiff } from '../rpc/native-session.js';

const MAX_COMPACT_DIFF_FILES = 2;
const MAX_COMPACT_DIFF_LINES = 60;
const MAX_EAGER_DIFF_BYTES = 16 * 1024;
const MAX_EAGER_DIFF_INPUT_LINES = 120;

export interface NativeToolDiffSummary {
  files: number;
  additions?: number;
  deletions?: number;
  totalLines?: number;
  compact: boolean;
  deferred?: boolean;
  label: string;
}

function cheapLineCount(text: string | null): number {
  if (!text) return 0;
  let lines = 1;
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === 10) lines++;
  }
  return lines;
}

const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Count added and deleted lines strictly inside unified-diff hunks (`@@ ... @@`), so removing a
 * Markdown `---` rule (`----`) or adding `++counter` (`+++counter`) is counted accurately while
 * file header lines (`--- `/`+++ `) outside hunks are ignored.
 */
export function countUnifiedDiffLines(diffText: string): {
  additions: number;
  deletions: number;
  totalLines: number;
} {
  const lines = diffText.split('\n');
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  let remainingOld = 0;
  let remainingNew = 0;
  for (const line of lines) {
    const header = HUNK_HEADER_PATTERN.exec(line);
    if (header) {
      inHunk = true;
      remainingOld = header[2] === undefined ? 1 : Number(header[2]);
      remainingNew = header[4] === undefined ? 1 : Number(header[4]);
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('\\')) continue;
    if (line.startsWith('+') && remainingNew > 0) {
      additions++;
      remainingNew--;
    } else if (line.startsWith('-') && remainingOld > 0) {
      deletions++;
      remainingOld--;
    } else if (line.startsWith(' ') && remainingOld > 0 && remainingNew > 0) {
      remainingOld--;
      remainingNew--;
    }
    if (remainingOld === 0 && remainingNew === 0) {
      inHunk = false;
    }
  }
  return { additions, deletions, totalLines: lines.length };
}

/**
 * Summarize a tool's diffs while enforcing a cheap byte/line pre-check BEFORE generating any
 * unified diff patch, preventing large edits from stalling render frames.
 */
export function summarizeToolDiffs(
  diffs: readonly NativeToolDiff[] | undefined,
  formatDiff: (diff: NativeToolDiff) => string = nativeToolDiffText,
): NativeToolDiffSummary | undefined {
  if (!diffs?.length) return undefined;
  let overBudget = diffs.length > MAX_COMPACT_DIFF_FILES;
  if (!overBudget) {
    let totalChars = 0;
    let totalInputLines = 0;
    for (const diff of diffs) {
      const oldText = diff.oldText ?? '';
      const newText = diff.newText;
      totalChars += oldText.length + newText.length;
      if (totalChars > MAX_EAGER_DIFF_BYTES) {
        overBudget = true;
        break;
      }
      totalInputLines += cheapLineCount(diff.oldText) + cheapLineCount(newText);
      if (totalInputLines > MAX_EAGER_DIFF_INPUT_LINES) {
        overBudget = true;
        break;
      }
    }
  }
  if (overBudget) {
    return {
      files: diffs.length,
      compact: false,
      deferred: true,
      label: diffs.length === 1 ? 'Large diff' : `${diffs.length} files`,
    };
  }
  let additions = 0;
  let deletions = 0;
  let totalLines = 0;
  for (const diff of diffs) {
    const counts = countUnifiedDiffLines(formatDiff(diff));
    additions += counts.additions;
    deletions += counts.deletions;
    totalLines += counts.totalLines;
  }
  const compact = diffs.length <= MAX_COMPACT_DIFF_FILES && totalLines <= MAX_COMPACT_DIFF_LINES;
  const countPrefix = diffs.length > 1 ? `${diffs.length} files · ` : '';
  return {
    files: diffs.length,
    additions,
    deletions,
    totalLines,
    compact,
    label: `${countPrefix}+${additions} −${deletions}`,
  };
}
