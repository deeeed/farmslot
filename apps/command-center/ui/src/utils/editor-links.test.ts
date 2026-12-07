import assert from 'node:assert/strict';
import test from 'node:test';

import { EDITORS as SLOT_VIEW_EDITORS } from '../components/slot-view/slot-view-model.js';

import {
  buildEditorUrl,
  EDITORS,
  encodeEditorUriPath,
  isLocalEditorHost,
  joinWorkspaceFilePath,
  openEditorUrl,
  resolveNativeEditorHost,
} from './editor-links.js';

test('slot-view-model re-exports the shared EDITORS catalog', () => {
  assert.equal(SLOT_VIEW_EDITORS, EDITORS);
  assert.deepEqual(
    EDITORS.map((option) => option.id),
    ['cursor', 'vscode'],
  );
});

test('buildEditorUrl constructs local Cursor and VS Code deep links with optional file and line', () => {
  assert.equal(
    buildEditorUrl({ editor: 'cursor', cwd: '/Users/dev/repo/' }),
    'cursor://file/Users/dev/repo',
  );
  assert.equal(
    buildEditorUrl({
      editor: 'vscode',
      cwd: '/Users/dev/repo',
      relativePath: 'src/app.ts',
      line: 42,
    }),
    'vscode://file/Users/dev/repo/src/app.ts:42',
  );
  // Line number is omitted when opening a directory rather than a file.
  assert.equal(
    buildEditorUrl({ editor: 'cursor', cwd: '/Users/dev/repo', line: 10 }),
    'cursor://file/Users/dev/repo',
  );
});

test('buildEditorUrl constructs SSH remote deep links for non-local hosts', () => {
  assert.equal(
    buildEditorUrl({
      editor: 'cursor',
      cwd: '/Users/dev/my repo',
      relativePath: 'src/file#1.ts',
      line: 17,
      host: 'mini.local',
    }),
    'cursor://vscode-remote/ssh-remote+mini.local/Users/dev/my%20repo/src/file%231.ts:17',
  );
  assert.equal(
    buildEditorUrl({
      editor: 'vscode',
      cwd: '/srv/work',
      host: 'dev@box.internal',
    }),
    'vscode://vscode-remote/ssh-remote+dev%40box.internal/srv/work',
  );
});

test('isLocalEditorHost treats empty, local, and loopback hosts as local', () => {
  assert.equal(isLocalEditorHost(undefined), true);
  assert.equal(isLocalEditorHost(''), true);
  assert.equal(isLocalEditorHost('local'), true);
  assert.equal(isLocalEditorHost('LOCALHOST'), true);
  assert.equal(isLocalEditorHost('127.0.0.1'), true);
  assert.equal(isLocalEditorHost('macpro'), false);
});

test('resolveNativeEditorHost maps the local gateway machine to empty host and keeps remote nodes', () => {
  const slots = [
    {
      machine: 'macpro',
      health: { ssh: 'LOCAL', device: '-', devserver: 'OK', cdp: '-', fixtures: 'OK' },
    },
    {
      machine: 'mini',
      health: { ssh: 'OK', device: '-', devserver: 'OK', cdp: '-', fixtures: 'OK' },
    },
  ];
  assert.equal(resolveNativeEditorHost('local', slots), '');
  assert.equal(resolveNativeEditorHost('macpro', slots), '');
  assert.equal(resolveNativeEditorHost('mini', slots), 'mini');
});

test('joinWorkspaceFilePath rejects parent traversal and encodeEditorUriPath preserves Windows drives', () => {
  assert.equal(joinWorkspaceFilePath('/Users/dev/repo', '../secret.txt'), '/Users/dev/repo');
  assert.equal(
    joinWorkspaceFilePath('/Users/dev/repo', './src/index.ts'),
    '/Users/dev/repo/src/index.ts',
  );
  assert.equal(encodeEditorUriPath('C:\\Users\\dev\\my file.ts'), '/C:/Users/dev/my%20file.ts');
});

test('openEditorUrl validates allowed editor schemes before invoking opener', () => {
  const opened: string[] = [];
  assert.equal(
    openEditorUrl('cursor://file/Users/dev/repo', (href) => opened.push(href)),
    true,
  );
  assert.equal(
    openEditorUrl('vscode://file/Users/dev/repo', (href) => opened.push(href)),
    true,
  );
  assert.equal(
    openEditorUrl('javascript:alert(1)', (href) => opened.push(href)),
    false,
  );
  assert.equal(
    openEditorUrl('https://example.com', (href) => opened.push(href)),
    false,
  );
  assert.deepEqual(opened, ['cursor://file/Users/dev/repo', 'vscode://file/Users/dev/repo']);
});
