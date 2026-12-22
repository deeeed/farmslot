import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  Methods,
  type NativeNodeListDirResult,
  type NativeSessionCatalogResult,
} from '@farmslot/protocol';
import { nativeLaunchChoices } from '@farmslot/review-dispatch';

import { litBindings, litText } from '../../testing/lit-text.js';

import {
  buildFolderBreadcrumbs,
  NativeWorkspaceFolderBrowser,
} from './native-workspace-folder-browser.js';
import { NativeWorkspacePicker } from './native-workspace-picker.js';

function makeBrowser(
  request: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
) {
  const el = Object.create(
    NativeWorkspaceFolderBrowser.prototype,
  ) as NativeWorkspaceFolderBrowser & {
    events: Array<{ type: string; detail: unknown }>;
  };
  el.events = [];
  Object.assign(el, { requestUpdate: () => undefined });
  Object.assign(el, {
    executionNodeId: 'macpro',
    path: '/Users/alex/dev',
    allowedRoots: ['/Users/alex/dev', '/Users/alex'],
    homeDirectory: '/Users/alex',
    disabled: false,
    listing: null,
    loading: false,
    error: '',
    requestSeq: 0,
    lastLoadedKey: '',
    api: { request },
    dispatchEvent: (event: CustomEvent) => {
      el.events.push({ type: event.type, detail: event.detail });
      return true;
    },
  });
  return el;
}

test('buildFolderBreadcrumbs anchors at the deepest matching authorized root and builds clickable segments', () => {
  assert.deepEqual(
    buildFolderBreadcrumbs(
      '/Users/alex/dev/farmslot/packages',
      ['/Users/alex', '/Users/alex/dev'],
      '/Users/alex',
    ),
    [
      { label: '~/dev', path: '/Users/alex/dev' },
      { label: 'farmslot', path: '/Users/alex/dev/farmslot' },
      { label: 'packages', path: '/Users/alex/dev/farmslot/packages' },
    ],
  );

  assert.deepEqual(buildFolderBreadcrumbs('/Users/alex', ['/Users/alex'], '/Users/alex'), [
    { label: '~', path: '/Users/alex' },
  ]);
});

test('NativeWorkspaceFolderBrowser lists authorized dirs, drills down, navigates up, and selects current folder', async () => {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const responses: Record<string, NativeNodeListDirResult> = {
    '/Users/alex/dev': {
      executionNodeId: 'macpro',
      path: '/Users/alex/dev',
      parentPath: null,
      allowedRoots: ['/Users/alex/dev'],
      entries: [
        { name: 'farmslot', path: '/Users/alex/dev/farmslot', directory: true },
        { name: 'notes', path: '/Users/alex/dev/notes', directory: true },
      ],
      truncated: false,
    },
    '/Users/alex/dev/farmslot': {
      executionNodeId: 'macpro',
      path: '/Users/alex/dev/farmslot',
      parentPath: '/Users/alex/dev',
      allowedRoots: ['/Users/alex/dev'],
      entries: [{ name: 'apps', path: '/Users/alex/dev/farmslot/apps', directory: true }],
      truncated: false,
    },
  };
  const browser = makeBrowser(async (method, params) => {
    calls.push({ method, params });
    const p = (params?.path as string | undefined) ?? '/Users/alex/dev';
    return responses[p];
  });

  await browser.browse('/Users/alex/dev', true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, Methods.NATIVE_NODE_LIST_DIR);
  assert.deepEqual(calls[0]?.params, { executionNodeId: 'macpro', path: '/Users/alex/dev' });
  assert.deepEqual(browser.events.at(-1), {
    type: 'folder-navigate',
    detail: { path: '/Users/alex/dev' },
  });

  const rootText = litText(browser.render());
  assert.match(rootText, /data-testid="folder-browser-up"/);
  assert.match(rootText, /data-folder-path=\/Users\/alex\/dev\/farmslot/);
  assert.match(rootText, /farmslot/);
  assert.match(rootText, /notes/);

  // Drill down into child directory.
  await browser.browse('/Users/alex/dev/farmslot', true);
  const nestedTpl = browser.render();
  const nestedText = litText(nestedTpl);
  assert.match(nestedText, /Go up to \/Users\/alex\/dev/);
  assert.match(nestedText, /data-folder-path=\/Users\/alex\/dev\/farmslot\/apps/);

  // Trigger Select current folder action (litBindings yields outer template bindings first: [Up, Select, ...nested]).
  const clicks = litBindings(nestedTpl, '@click=') as Array<() => void>;
  clicks[1]?.();
  assert.deepEqual(browser.events.at(-1), {
    type: 'folder-select',
    detail: { path: '/Users/alex/dev/farmslot' },
  });
});

test('NativeWorkspaceFolderBrowser surfaces errors cleanly and offers reset to root', async () => {
  const browser = makeBrowser(async () => {
    throw new Error('Requested path is outside authorized node roots');
  });

  await browser.browse('/etc', false);
  const text = litText(browser.render());
  assert.match(text, /data-testid="folder-browser-error"/);
  assert.match(text, /outside authorized node roots/);
  assert.match(text, /data-testid="folder-browser-reset-root"/);
});

test('NativeWorkspacePicker Custom Folder tab renders the authorized folder browser for the selected node', () => {
  const catalog: NativeSessionCatalogResult = {
    runners: [],
    executionNodes: [
      {
        executionNodeId: 'farm-node',
        label: 'farm-node',
        homeDirectory: '/Users/dev',
        allowedRoots: ['/Users/dev/repos', '/Users/dev'],
      },
    ],
    contexts: [
      {
        executionNodeId: 'farm-node',
        cwd: '/Users/dev/repos/app',
        label: 'app-1',
        slotId: 'app-1',
        project: 'app',
      },
    ],
  };
  const choices = nativeLaunchChoices(catalog, { projects: [], machines: [] });
  const picker = Object.create(NativeWorkspacePicker.prototype) as NativeWorkspacePicker;
  Object.assign(picker, { requestUpdate: () => undefined });
  Object.assign(picker, {
    choices,
    catalogNodes: catalog.executionNodes ?? [],
    unavailableNodes: [],
    sessions: [],
    recentFolders: () => [],
    value: '',
    executionNodeId: 'farm-node',
    cwd: '/Users/dev/repos',
    customCwd: true,
    disabled: false,
    opened: true,
    tab: 'custom',
    query: '',
    nodeFilter: 'all',
    customNodeId: 'farm-node',
    customPath: '/Users/dev/repos',
    customError: '',
    activeIndex: -1,
    api: { request: async () => ({}) },
  });

  const text = litText(picker.render());
  assert.match(text, /Browse authorized folders/);
  assert.match(text, /<native-workspace-folder-browser/);
  assert.match(text, /data-testid="native-custom-folder-browser"/);
});
