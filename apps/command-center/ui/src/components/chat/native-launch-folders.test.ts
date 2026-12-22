import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { LaunchMemory, NativeSessionCatalogResult } from '@farmslot/protocol';
import { nativeLaunchChoices } from '@farmslot/review-dispatch';

import {
  matchCatalogNode,
  rememberedLaunch,
  suggestCustomFolderRoots,
} from './native-launch-folders.js';
import { extractNativePickerNodes } from './native-workspace-picker-model.js';

const nameOf = (id: string) => (id === 'local' ? 'macwork' : id);

const catalog: NativeSessionCatalogResult = {
  runners: [],
  executionNodes: [
    {
      executionNodeId: 'local',
      label: 'local',
      homeDirectory: '/Users/work',
    },
    { executionNodeId: 'macpro', label: 'macpro', homeDirectory: '/Users/pro' },
    { executionNodeId: 'mini', label: 'mini', unavailableReason: 'offline' },
  ],
  contexts: [
    { executionNodeId: 'local', cwd: '/repos/app', label: 'app' },
    { executionNodeId: 'macpro', cwd: '/pro/app', label: 'pro-app' },
  ],
};
const choices = nativeLaunchChoices(catalog, { projects: [], machines: [] });
const nodes = catalog.executionNodes ?? [];
const folder = (nodeId: string, path: string) => ({ nodeId, path });

function launch(memory: LaunchMemory, requested = '') {
  const target = rememberedLaunch(memory, choices, nodes, requested, nameOf);
  return target && [target.choice.executionNodeId, target.choice.kind, target.cwd];
}

test('a chat starts where a terminal last did, under the catalog name of that machine', () => {
  const memory = {
    lastNodeId: 'macwork',
    recentFolders: [
      folder('macpro', '/pro/x'),
      folder('macwork', '~/dev'),
      folder('macwork', '/repos/app'),
    ],
  };
  assert.deepEqual(launch(memory), ['local', 'custom', '/Users/work/dev']);
  assert.deepEqual(launch(memory, 'macpro'), ['macpro', 'custom', '/pro/x']);
  assert.deepEqual(launch({ ...memory, recentFolders: [folder('macwork', '/repos/app')] }), [
    'local',
    'workspace',
    '/repos/app',
  ]);
  assert.deepEqual(launch({ lastNodeId: 'macpro', recentFolders: [] }), [
    'macpro',
    'workspace',
    '/pro/app',
  ]);
});

test('an offline, removed or never used machine leaves the usual default', () => {
  for (const lastNodeId of ['mini', 'retired', ''])
    assert.equal(launch({ lastNodeId, recentFolders: [folder('mini', '/x')] }), undefined);
  assert.equal(matchCatalogNode(choices, 'macwork', nameOf), 'local');
  assert.equal(matchCatalogNode(choices, 'mini', nameOf), undefined);
});

test('the custom folder tab offers remembered folders after home, each once', () => {
  const roots = suggestCustomFolderRoots(
    choices,
    extractNativePickerNodes(choices, nodes),
    [{ executionNodeId: 'local', cwd: '/Users/work/dev' }],
    'local',
    [folder('macwork', '~/dev'), folder('macwork', '~'), folder('macpro', '/pro/x')],
  );
  assert.deepEqual(
    roots.map(({ kind, path }) => [kind, path]),
    [
      ['home', '/Users/work'],
      ['recent', '/Users/work/dev'],
      ['recent', '/pro/x'],
      ['root', '/repos'],
    ],
  );
});
