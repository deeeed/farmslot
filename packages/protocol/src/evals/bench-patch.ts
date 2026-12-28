import { sha256 as sha256Of } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { createTwoFilesPatch, formatPatch, parsePatch } from 'diff';

import type {
  EvalBenchDiffFile,
  EvalBenchPatch,
  EvalBenchPatchTotals,
} from '../contracts/eval-bench.js';

export function benchDiffFiles(patch: string): EvalBenchDiffFile[] {
  let parsed: ReturnType<typeof parsePatch>;
  try {
    parsed = parsePatch(patch);
  } catch {
    throw new Error('Retained unified patch cannot be parsed');
  }
  return parsed.map((file) => {
    const name =
      (file.newFileName === '/dev/null' ? file.oldFileName : file.newFileName) ??
      file.index ??
      'Unknown file';
    const filePath = name.replace(/^[ab]\//, '');
    const lines = file.hunks.flatMap((hunk) => hunk.lines);
    const test =
      /(^|\/)(__tests__|tests?|specs?)(\/|$)|\.(test|spec)\.[^/]+$|_test\.[^/]+$|(^|\/)test_[^/]+$/.test(
        filePath,
      );
    return {
      path: filePath,
      additions: lines.filter((line) => line.startsWith('+')).length,
      deletions: lines.filter((line) => line.startsWith('-')).length,
      text: formatPatch(file),
      kind: test ? 'test' : /\.(md|txt|json|ya?ml|lock)$/.test(filePath) ? 'other' : 'code',
    };
  });
}

export const missingBenchPatch = (
  missingReason: string,
  sha256: string | null = null,
): EvalBenchPatch => ({ text: null, sha256, files: [], totals: null, missingReason });

/** The digest a frozen patch is recorded under. Browsers offer their own only on secure origins. */
export const benchPatchSha256 = (bytes: Uint8Array): string => bytesToHex(sha256Of(bytes));

/** A retained patch with its files counted. Throws on a unified patch that cannot be parsed. */
export function readBenchPatch(text: string, sha256: string | null): EvalBenchPatch {
  // The parser reads an empty text as one unnamed file.
  const files = text.trim() ? benchDiffFiles(text) : [];
  if (text.trim() && !files.length)
    return missingBenchPatch('Retained artifact is not a parseable unified patch', sha256);
  const totals: EvalBenchPatchTotals = {
    additions: 0,
    deletions: 0,
    codeLines: 0,
    testLines: 0,
    otherLines: 0,
  };
  for (const { additions, deletions, kind } of files) {
    totals.additions += additions;
    totals.deletions += deletions;
    totals[`${kind}Lines`] += additions + deletions;
  }
  return { text, sha256, files, totals, missingReason: null };
}

/** Callback mode yields between edit lengths. All calls share their caller's deadline. */
export function createBenchPatchDiff(
  beforeName: string,
  afterName: string,
  before: string,
  after: string,
  remainingMs: number,
): Promise<string | null> {
  if (remainingMs <= 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    createTwoFilesPatch(beforeName, afterName, before, after, undefined, undefined, {
      timeout: remainingMs,
      maxEditLength: 1024,
      callback: (patch) => resolve(patch ?? null),
    });
  });
}
