import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createTextDiff,
  nativeToolDiffText,
  textDiffHunks,
} from '../../src/client-cache/text-diff.js';
import type { NativeToolDiff } from '../../src/rpc/native-session.js';

test('shared text diffs retain unchanged context and exact line edits', () => {
  const text = createTextDiff('note.txt', 'note.txt', 'one\ntwo\nthree\n', 'one\nchanged\nthree\n');
  assert.match(text, / one\n-two\n\+changed\n three/);
});

test('native tool diffs support creation outside Git and reuse the same formatted body', () => {
  const diff: NativeToolDiff = { path: 'new.txt', oldText: null, newText: 'created\n' };
  const text = nativeToolDiffText(diff);
  assert.match(text, /--- \/dev\/null/);
  assert.match(text, /\+created/);
  assert.equal(nativeToolDiffText(diff), text);
});

test('line hunks carry source text verbatim and stop at the edit budget', () => {
  assert.deepEqual(textDiffHunks('+a\n-b\n\\c', '+a\n<script>x</script>\n\\c\n', 4), [
    {
      baseStart: 1,
      baseLines: 3,
      headStart: 1,
      headLines: 3,
      lines: [
        { kind: 'context', text: '+a' },
        { kind: 'remove', text: '-b' },
        { kind: 'remove', text: '\\c' },
        { kind: 'note', text: 'No newline at end of file' },
        { kind: 'add', text: '<script>x</script>' },
        { kind: 'add', text: '\\c' },
      ],
    },
  ]);
  assert.deepEqual(textDiffHunks('same', 'same', 1), []);
  assert.equal(textDiffHunks('a\nb', 'c\nd', 3), undefined);
});
