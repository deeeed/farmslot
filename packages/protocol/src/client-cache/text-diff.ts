import { createTwoFilesPatch, structuredPatch } from 'diff';

import type { DropDiffHunk, DropDiffLine } from '../rpc/clip.js';
import type { NativeToolDiff } from '../rpc/native-session.js';

/** One formatter for decision previews and native tool edits on both clients. */
export function createTextDiff(
  beforePath: string,
  afterPath: string,
  before: string,
  after: string,
): string {
  return createTwoFilesPatch(beforePath, afterPath, before, after, '', '', { context: 3 });
}

const LINE_KINDS: Readonly<Record<string, DropDiffLine['kind']>> = {
  ' ': 'context',
  '-': 'remove',
  '+': 'add',
  '\\': 'note',
};

/** Line hunks between two texts, or undefined once they differ by more than `maxEdits` lines. */
export function textDiffHunks(
  before: string,
  after: string,
  maxEdits: number,
): DropDiffHunk[] | undefined {
  const patch = structuredPatch('', '', before, after, '', '', {
    context: 3,
    maxEditLength: maxEdits,
  });
  return patch?.hunks.map((hunk) => ({
    baseStart: hunk.oldStart,
    baseLines: hunk.oldLines,
    headStart: hunk.newStart,
    headLines: hunk.newLines,
    lines: hunk.lines.map((line) => ({
      kind: LINE_KINDS[line[0]!] ?? 'context',
      text: line.slice(line[0] === '\\' ? 2 : 1),
    })),
  }));
}

const toolDiffText = new WeakMap<NativeToolDiff, string>();

/** Formatting is demand-driven by the open tool detail, never by incoming text deltas. */
export function nativeToolDiffText(diff: NativeToolDiff): string {
  let text = toolDiffText.get(diff);
  if (text === undefined) {
    text =
      `diff --git a/${diff.path} b/${diff.path}\n` +
      createTextDiff(
        diff.oldText === null ? '/dev/null' : diff.path,
        diff.path,
        diff.oldText ?? '',
        diff.newText,
      );
    toolDiffText.set(diff, text);
  }
  return text;
}
