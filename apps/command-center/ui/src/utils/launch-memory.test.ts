import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { EMPTY_LAUNCH_MEMORY, type LaunchMemory } from '@farmslot/protocol';

const gateway = { saved: EMPTY_LAUNCH_MEMORY, saves: 0, failure: '' };
let shown: LaunchMemory = EMPTY_LAUNCH_MEMORY;
let workspace = 'ada';
let slots: object[] | undefined;
let onHydrate = () => {};

mock.module('./operator-prefs.js', {
  namedExports: {
    operatorPrefs: {
      hydrate: async () => {
        onHydrate();
        shown = gateway.saved;
      },
    },
    readOperatorPrefs: () => ({ 'launch.memory': shown }),
    saveOperatorPrefs: async (changes: { 'launch.memory': LaunchMemory }) => {
      if (gateway.failure) throw new Error(gateway.failure);
      gateway.saves += 1;
      shown = gateway.saved = changes['launch.memory'];
    },
  },
});
mock.module('../resource-cache.js', {
  namedExports: { getResourceWorkspaceKey: () => workspace },
});
mock.module('../state.js', {
  namedExports: { getState: () => ({ fleet: slots && { slots } }) },
});
const { readLaunchMemory, rememberLaunch } = await import('./launch-memory.js');

const folder = (nodeId: string, path: string) => ({ nodeId, path });

beforeEach(() => {
  Object.assign(gateway, { saved: EMPTY_LAUNCH_MEMORY, saves: 0, failure: '' });
  shown = EMPTY_LAUNCH_MEMORY;
  workspace = 'ada';
  slots = [{ machine: 'macwork', health: { ssh: 'LOCAL' } }];
  onHydrate = () => {};
});

test('launches add to what other devices saved, and a repeated one saves nothing', async () => {
  gateway.saved = { lastNodeId: 'mini', recentFolders: [folder('mini', '/elsewhere')] };
  await Promise.all([rememberLaunch('local', '/a'), rememberLaunch('mini', '/b')]);
  assert.deepEqual(gateway.saved, {
    lastNodeId: 'mini',
    recentFolders: [folder('mini', '/b'), folder('macwork', '/a'), folder('mini', '/elsewhere')],
  });
  await rememberLaunch('mini', '/b/');
  assert.equal(gateway.saves, 2);
});

test('a machine saved as local before the fleet loaded reads under its name', async () => {
  slots = undefined;
  await rememberLaunch('macwork', '/a');
  await rememberLaunch('local', '/a');
  assert.equal(readLaunchMemory().lastNodeId, 'local');
  slots = [{ machine: 'macwork', health: { ssh: 'LOCAL' } }];
  assert.deepEqual(readLaunchMemory(), {
    lastNodeId: 'macwork',
    recentFolders: [folder('macwork', '/a')],
  });
});

test('a launch is never saved for the person who signed in after it', async () => {
  onHydrate = () => (workspace = 'bob');
  await rememberLaunch('mini', '/a');
  assert.equal(gateway.saves, 0);
});

test('a failed save does not stop the next one', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  gateway.failure = 'offline';
  await rememberLaunch('mini', '/a');
  assert.equal(warn.mock.callCount(), 1);
  gateway.failure = '';
  await rememberLaunch('mini', '/b');
  assert.deepEqual(gateway.saved.recentFolders, [folder('mini', '/b')]);
});
