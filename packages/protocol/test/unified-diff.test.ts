import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseUnifiedDiff,
  parseUnifiedDiffHunks,
  parseUnifiedDiffWithHunks,
  splitUnifiedDiff,
} from '../src/unified-diff.js';

const sampleGitDiff = [
  'commit abc123',
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,3 +1,3 @@',
  ' keep',
  '-old',
  '+new',
  ' keep',
].join('\n');

test('splitUnifiedDiff preserves preamble and counts additions/deletions per file', () => {
  const split = splitUnifiedDiff(sampleGitDiff);
  assert.equal(split.preamble, 'commit abc123');
  assert.equal(split.files.length, 1);
  assert.deepEqual(
    split.files.map(({ path, additions, deletions }) => ({ path, additions, deletions })),
    [{ path: 'src/app.ts', additions: 1, deletions: 1 }],
  );
});

test('parseUnifiedDiff handles non-git diffs and parseUnifiedDiffWithHunks computes line numbers', () => {
  const diff = [
    '--- a/src/one.ts\t2026-10-09 10:00:00',
    '+++ b/src/one.ts\t2026-10-09 10:01:00',
    '@@ -10,2 +10,2 @@',
    '-before',
    '+after',
    ' same',
  ].join('\n');

  const files = parseUnifiedDiff(diff);
  assert.equal(files[0]?.path, 'src/one.ts');
  assert.equal(files[0]?.additions, 1);
  assert.equal(files[0]?.deletions, 1);

  const withHunks = parseUnifiedDiffWithHunks(diff);
  const hunk = withHunks[0]?.hunks.find((candidate) => candidate.oldStart === 10);
  assert.ok(hunk);
  assert.deepEqual(
    hunk.lines.map(({ type, text, oldLine, newLine }) => ({ type, text, oldLine, newLine })),
    [
      { type: 'del', text: 'before', oldLine: 10, newLine: null },
      { type: 'add', text: 'after', oldLine: null, newLine: 10 },
      { type: 'context', text: 'same', oldLine: 11, newLine: 11 },
    ],
  );
  assert.equal(parseUnifiedDiffHunks(withHunks[0]!.diff).length, withHunks[0]!.hunks.length);
});
