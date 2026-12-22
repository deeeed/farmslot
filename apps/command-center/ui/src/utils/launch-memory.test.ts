import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { EMPTY_LAUNCH_MEMORY, type LaunchMemory } from '@farmslot/protocol';

let shown: LaunchMemory = EMPTY_LAUNCH_MEMORY;
let failure = '';
const saves: unknown[] = [];
let slots: object[] | undefined;

mock.module('./operator-prefs.js', {
  namedExports: {
    readOperatorPrefs: () => ({ 'launch.memory': shown }),
    saveOperatorPrefs: async (changes: unknown) => {
      if (failure) throw new Error(failure);
      saves.push(changes);
    },
  },
});
mock.module('../state.js', {
  namedExports: { getState: () => ({ fleet: slots && { slots } }) },
});
const { readLaunchMemory, rememberLaunch } = await import('./launch-memory.js');

const folder = (nodeId: string, path: string) => ({ nodeId, path });

test('a launch sends only itself, under the machine name both launchers use', async () => {
  slots = [{ machine: 'macwork', health: { ssh: 'LOCAL' } }];
  await rememberLaunch('local', '/a/');
  await rememberLaunch('not a node', '/a');
  assert.deepEqual(saves, [
    { 'launch.memory': { lastNodeId: 'macwork', recentFolders: [folder('macwork', '/a')] } },
  ]);
});

test('folders saved as local before the fleet loaded read once, under the machine name', () => {
  shown = {
    lastNodeId: 'local',
    recentFolders: [folder('local', '/a'), folder('macwork', '/a'), folder('mini', '/a')],
  };
  slots = undefined;
  assert.equal(readLaunchMemory().lastNodeId, 'local');
  slots = [{ machine: 'macwork', health: { ssh: 'LOCAL' } }];
  assert.deepEqual(readLaunchMemory(), {
    lastNodeId: 'macwork',
    recentFolders: [folder('macwork', '/a'), folder('mini', '/a')],
  });
});

test('a launch that cannot be remembered is reported and changes nothing else', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  failure = 'offline';
  await rememberLaunch('mini', '/a');
  assert.equal(warn.mock.callCount(), 1);
});
