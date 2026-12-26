import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parsePatchFiles } from '@pierre/diffs';

import { selectedDiffLines } from './diff-line-selection.js';

const PATCH = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -10,5 +10,6 @@
 ten
-old eleven
-old twelve
+new eleven
+new twelve
+new thirteen
 thirteen
 fourteen
@@ -40,2 +41,1 @@
 forty
-gone
`;
const file = parsePatchFiles(PATCH)[0]!.files[0]!;

test('a unified selection takes the patch lines between its ends, in either direction', () => {
  assert.deepEqual(selectedDiffLines(file, { start: 11, end: 12, side: 'additions' }, 'unified'), {
    lineNumber: 11,
    endLineNumber: 12,
    code: '+new eleven\n+new twelve',
  });
  const mixed = { start: 14, side: 'additions', end: 12, endSide: 'deletions' } as const;
  assert.deepEqual(selectedDiffLines(file, mixed, 'unified'), {
    lineNumber: 11,
    endLineNumber: 14,
    code: '-old twelve\n+new eleven\n+new twelve\n+new thirteen\n thirteen',
  });
});

test('removed lines keep their old numbers and say so', () => {
  assert.deepEqual(selectedDiffLines(file, { start: 11, end: 12, side: 'deletions' }, 'unified'), {
    lineNumber: 11,
    endLineNumber: 12,
    removed: true,
    code: '-old eleven\n-old twelve',
  });
  assert.deepEqual(selectedDiffLines(file, { start: 41, end: 41, side: 'deletions' }, 'unified'), {
    lineNumber: 41,
    endLineNumber: 41,
    removed: true,
    code: '-gone',
  });
});

test('a split selection takes both sides of the rows it highlights', () => {
  assert.deepEqual(selectedDiffLines(file, { start: 11, end: 11, side: 'additions' }, 'split'), {
    lineNumber: 11,
    endLineNumber: 11,
    code: '-old eleven\n+new eleven',
  });
});

test('a line outside the diff selects nothing', () => {
  assert.equal(selectedDiffLines(file, { start: 11, end: 30 }, 'unified'), null);
});
