import assert from 'node:assert/strict';
import { test } from 'node:test';

import { terminalFilePaths } from './terminal-file-links.js';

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
