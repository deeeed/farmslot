import assert from 'node:assert/strict';
import test from 'node:test';

import { nothing } from 'lit';

import { litBindings, litText } from '../../testing/lit-text.js';

import { type FileEntry, FileTree } from './file-tree.js';

interface TestFileTree {
  entries: FileEntry[];
  gitStatus: Map<string, 'M' | 'A' | 'D' | '?' | 'R'>;
  expandedPaths: Set<string>;
  selectedPath: string;
  expandAll: boolean;
  readOnly: boolean;
  actionsDisabled: boolean;
  disableUrlSync: boolean;
  _ctxMenu: null;
  _requestedExpandPaths: Set<string>;
  dispatchEvent(event: Event): boolean;
  render(): unknown;
}

function makeFileTree(entries: FileEntry[], expanded: string[] = []): TestFileTree {
  const tree = Object.create(FileTree.prototype) as TestFileTree;
  Object.assign(tree, { requestUpdate: () => undefined });
  Object.assign(tree, {
    entries,
    gitStatus: new Map(),
    expandedPaths: new Set(expanded),
    selectedPath: '',
    expandAll: false,
    readOnly: false,
    actionsDisabled: false,
    disableUrlSync: true,
    _ctxMenu: null,
    _requestedExpandPaths: new Set(),
    dispatchEvent: () => true,
  });
  return tree;
}

test('file-tree marks gitignored rows with .git-ignored, data-git-ignored="true", and (git ignored) tooltip', () => {
  const tree = makeFileTree([
    { name: 'dist', path: 'dist', type: 'directory', ignored: true },
    { name: 'src', path: 'src', type: 'directory' },
    { name: 'debug.log', path: 'debug.log', type: 'file', ignored: true },
    { name: 'README.md', path: 'README.md', type: 'file' },
  ]);

  const rendered = tree.render();
  const paths = litBindings(rendered, 'data-path=');
  const ignoredAttrs = litBindings(rendered, 'data-git-ignored=');
  const titles = litBindings(rendered, 'title=');
  const text = litText(rendered);

  // Directories sorted alphabetically first, then files alphabetically.
  assert.deepEqual(paths, ['dist', 'src', 'debug.log', 'README.md']);
  assert.deepEqual(ignoredAttrs, ['true', nothing, 'true', nothing]);
  assert.deepEqual(titles, ['dist (git ignored)', 'src', 'debug.log (git ignored)', 'README.md']);
  assert.match(text, /class="row\s+ignored git-ignored"\s+data-path=dist/);
  assert.match(text, /class="row\s+ignored git-ignored"\s+data-path=debug\.log/);
  assert.doesNotMatch(text, /git-ignored"\s+data-path=src/);
  assert.doesNotMatch(text, /git-ignored"\s+data-path=README\.md/);
});

test('file-tree inherits git-ignored styling and tooltip for children inside an expanded ignored folder', () => {
  const tree = makeFileTree(
    [
      {
        name: 'dist',
        path: 'dist',
        type: 'directory',
        ignored: true,
        children: [
          {
            name: 'chunks',
            path: 'dist/chunks',
            type: 'directory',
            children: [{ name: 'main.js', path: 'dist/chunks/main.js', type: 'file' }],
          },
          { name: 'bundle.js', path: 'dist/bundle.js', type: 'file' },
        ],
      },
      {
        name: 'src',
        path: 'src',
        type: 'directory',
        children: [{ name: 'app.ts', path: 'src/app.ts', type: 'file' }],
      },
    ],
    ['dist', 'dist/chunks', 'src'],
  );

  const rendered = tree.render();
  const paths = litBindings(rendered, 'data-path=');
  const ignoredAttrs = litBindings(rendered, 'data-git-ignored=');
  const titles = litBindings(rendered, 'title=');

  assert.deepEqual(paths, [
    'dist',
    'dist/chunks',
    'dist/chunks/main.js',
    'dist/bundle.js',
    'src',
    'src/app.ts',
  ]);
  assert.deepEqual(ignoredAttrs, ['true', 'true', 'true', 'true', nothing, nothing]);
  assert.deepEqual(titles, [
    'dist (git ignored)',
    'dist/chunks (git ignored)',
    'dist/chunks/main.js (git ignored)',
    'dist/bundle.js (git ignored)',
    'src',
    'src/app.ts',
  ]);
});

test('gitignored folders and files remain expandable and selectable', () => {
  const events: Array<{ type: string; detail: unknown }> = [];
  const tree = makeFileTree([
    { name: '.task', path: '.task', type: 'directory', ignored: true },
    { name: 'debug.log', path: 'debug.log', type: 'file', ignored: true },
  ]);
  tree.dispatchEvent = (event: Event) => {
    events.push({ type: event.type, detail: (event as CustomEvent).detail });
    return true;
  };

  const rendered = tree.render();
  const clickHandlers = litBindings(rendered, '@click=') as Array<
    (event: { altKey: boolean }) => void
  >;
  assert.equal(clickHandlers.length, 2);
  clickHandlers[0]!({ altKey: false });
  clickHandlers[1]!({ altKey: true });

  assert.deepEqual(events, [
    { type: 'dir-expand', detail: { path: '.task' } },
    { type: 'file-select', detail: { path: 'debug.log', otherPane: true } },
  ]);
});
