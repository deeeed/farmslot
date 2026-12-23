import assert from 'node:assert/strict';
import { test } from 'node:test';

import { terminalFileLinks, terminalFilePaths } from './terminal-file-links.js';

test('file paths in terminal text are links, web addresses and versions are not', () => {
  const found = (text: string) => terminalFilePaths(text).map((path) => path.text);
  assert.deepEqual(found('Edited src/app.ts:42 and (./lib/a-b.test.ts:3:7), ../x/y.md.'), [
    'src/app.ts:42',
    './lib/a-b.test.ts:3:7',
    '../x/y.md',
  ]);
  assert.deepEqual(found('at /Users/dev/repo/src/app.ts:9 or ~/notes/a.md'), [
    '/Users/dev/repo/src/app.ts:9',
    '~/notes/a.md',
  ]);
  assert.deepEqual(found('app.ts:12'), ['app.ts:12']);
  assert.deepEqual(found('https://example.org/src/app.ts v1.2.3 and/or 10:30 example.org'), []);
  assert.deepEqual(terminalFilePaths('  M src/app.ts')[0]?.index, 4);
});

/** A terminal of a given width showing one line, wrapped; `~` stands for the end of a wide cell. */
function wrapped(text: string, width: number) {
  const rows = text.match(new RegExp(`.{1,${width}}`, 'gu')) ?? [];
  const getLine = (row: number) => {
    const cells = [...(rows[row] ?? '')];
    return row < rows.length
      ? {
          isWrapped: row > 0,
          length: cells.length,
          getCell: (column: number) => ({
            getChars: () => (cells[column] === '~' ? '' : (cells[column] ?? '')),
            getWidth: () => (cells[column] === '~' ? 0 : 1),
          }),
        }
      : undefined;
  };
  return { buffer: { active: { getLine } }, options: {} };
}

test('a path wrapped over rows is one link on each of them, never a part of it', () => {
  const at = (text: string, width: number, row: number) => {
    let links: unknown;
    terminalFileLinks(wrapped(text, width), new EventTarget(), () => true).provideLinks(
      row,
      (found) => (links = found?.map(({ text: path, range }) => ({ path, range }))),
    );
    return links;
  };
  const link = {
    path: 'src/lib/app.ts:42',
    range: { start: { x: 6, y: 1 }, end: { x: 2, y: 3 } },
  };
  for (const row of [1, 2, 3]) assert.deepEqual(at('Edit src/lib/app.ts:42 ok', 10, row), [link]);
  // The path ends on the second row, so the third has no link.
  assert.equal(at('see a/b/cdef.ts and more', 8, 3), undefined);
  // Of a line too long to read whole, a path that goes on past what was read is no link.
  const long = `${'dir.a/'.repeat(80)}app.ts`;
  assert.deepEqual([at(long, 20, 1), at(long, 20, 22)], [undefined, undefined]);
  // A wide character moves the columns after it.
  assert.deepEqual(at('界~ src/a.ts', 40, 1), [
    { path: 'src/a.ts', range: { start: { x: 4, y: 1 }, end: { x: 11, y: 1 } } },
  ]);
});
