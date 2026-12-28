import assert from 'node:assert/strict';
import test from 'node:test';

import type * as monaco from 'monaco-editor';

import { createViewerModel } from './viewer-model.js';

test('an absolute path and a relative one both make a valid file address', () => {
  const parsed: string[] = [];
  const api = {
    Uri: {
      parse: (value: string) => {
        parsed.push(value);
        return value;
      },
    },
    editor: { getModel: () => null, createModel: () => ({}) },
  } as unknown as typeof monaco;
  for (const filePath of ['/private/tmp/app.ts', 'src/app.ts', ''])
    createViewerModel(api, { filePath, filename: '', content: '', language: 'typescript' });
  assert.deepEqual(parsed, [
    'file:///private/tmp/app.ts',
    'file:///src/app.ts',
    'file:///untitled',
  ]);
});
