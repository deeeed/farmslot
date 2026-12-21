import assert from 'node:assert/strict';
import test from 'node:test';

import type { DropDiffHunk, DropItem } from '@farmslot/protocol';

import {
  comparisonRefused,
  dropComparePair,
  dropPairKey,
  hunkCounts,
  numberedLines,
  omissionText,
} from './drop-changes-model.js';

const hunk: DropDiffHunk = {
  baseStart: 7,
  baseLines: 3,
  headStart: 9,
  headLines: 2,
  lines: [
    { kind: 'context', text: 'same' },
    { kind: 'remove', text: '<script>old()</script>\r' },
    { kind: 'remove', text: 'gone' },
    { kind: 'add', text: '<script>new()</script>' },
    { kind: 'note', text: 'No newline at end of file' },
  ],
};

test('each line keeps its text and its number in the revision that has it', () => {
  assert.deepEqual(numberedLines(hunk), [
    { kind: 'context', text: 'same', base: 7, head: 9 },
    { kind: 'remove', text: '<script>old()</script>␍', base: 8 },
    { kind: 'remove', text: 'gone', base: 9 },
    { kind: 'add', text: '<script>new()</script>', head: 10 },
    { kind: 'note', text: 'No newline at end of file' },
  ]);
  assert.deepEqual(hunkCounts([hunk, hunk]), { added: 2, removed: 4 });
  assert.match(omissionText('edits'), /Too many lines/);
  assert.match(omissionText('not-utf8'), /UTF-8/);
});

test('a held comparison is dropped when the gateway refuses the pair, not when it is away', () => {
  assert.equal(comparisonRefused({ code: 'DROP_REVISION_CORRUPT' }), true);
  assert.equal(comparisonRefused({ code: 'DROP_REVISION_STALE' }), true);
  assert.equal(comparisonRefused({ code: 'OFFLINE' }), false);
  assert.equal(comparisonRefused(undefined), false);
});

test('only a drop with an earlier revision names a pair, and a push changes its key', () => {
  const drop: DropItem = {
    id: 'd',
    kind: 'artifact',
    text: '',
    principalId: 'p',
    createdAt: '',
    artifact: { contentType: 'text/html', byteLength: 1, sha256: 'b', path: '' },
  };
  assert.equal(dropComparePair(undefined), undefined);
  assert.equal(dropComparePair(drop), undefined);
  assert.equal(dropPairKey(undefined), '');
  const previous = { contentType: 'text/html', byteLength: 1, sha256: 'a', pushedAt: '' } as const;
  const pair = dropComparePair({ ...drop, previous });
  assert.deepEqual(pair, { id: 'd', baseSha256: 'a', headSha256: 'b' });
  assert.equal(dropPairKey(pair), 'd:a:b');
});
