import assert from 'node:assert/strict';
import test from 'node:test';

import { prepareFileSearch } from '@farmslot/protocol/workspace-files';

import { FilePicker, highlightRuns } from './file-picker.js';

const list = (paths: string[], complete = true) => ({
  paths,
  files: prepareFileSearch(paths),
  complete,
});

test('an empty query lists recent files, then changed ones, each once', () => {
  const picker = new FilePicker(list(['a.ts', 'b.ts', 'c.ts']), ['b.ts'], ['a.ts', 'b.ts']);
  assert.deepEqual(
    picker.rows(' ').rows.map(({ path, note }) => [path, note]),
    [
      ['b.ts', 'recent'],
      ['a.ts', 'changed'],
    ],
  );
  picker.setChanged(['c.ts']);
  assert.deepEqual(
    picker.rows('').rows.map((row) => row.path),
    ['b.ts', 'c.ts'],
  );
});

test('a query searches the list held now, and reads its position', () => {
  const index = list(['src/slot-view.ts']);
  const picker = new FilePicker(index, [], []);
  const found = picker.rows('slot:12:3');
  assert.deepEqual([found.rows[0].path, found.line, found.column], ['src/slot-view.ts', 12, 3]);
  Object.assign(index, list(['new-slot.ts']));
  assert.deepEqual(
    picker.rows('slot').rows.map((row) => row.path),
    ['new-slot.ts'],
  );
});

test('highlight runs cover the text once, at its place in the path', () => {
  assert.deepEqual(highlightRuns('slot.ts', 4, [0, 4, 5, 9]), [
    { text: 'sl', matched: true },
    { text: 'ot.', matched: false },
    { text: 't', matched: true },
    { text: 's', matched: false },
  ]);
});

test('a recent file that was deleted is not offered, unless the list may just lack it', () => {
  const rows = (complete: boolean) =>
    new FilePicker(list(['a.ts'], complete), ['gone.ts', 'a.ts'], []).rows('').rows;
  assert.deepEqual(
    rows(true).map((row) => row.path),
    ['a.ts'],
  );
  assert.equal(rows(false).length, 2);
});
