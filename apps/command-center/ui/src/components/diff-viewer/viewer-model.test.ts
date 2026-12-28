import assert from 'node:assert/strict';
import test from 'node:test';

import { createViewerModel } from './viewer-model.js';

test('an absolute path and a relative one both make a valid file address', () => {
  const parsed: string[] = [];
  const uri = {
    parse: (value: string) => {
      parsed.push(value);
      return value;
    },
  };
  const editor = { getModel: () => null, createModel: () => ({}) };
  const api = Object.assign(Object.create(null), { Uri: uri, editor });
  for (const filePath of ['/private/tmp/app.ts', 'src/app.ts', ''])
    createViewerModel(api, { filePath, filename: '', content: '', language: 'typescript' });
  assert.deepEqual(parsed, [
    'file:///private/tmp/app.ts',
    'file:///src/app.ts',
    'file:///untitled',
  ]);
});
