import assert from 'node:assert/strict';
import test from 'node:test';

import {
  EMPTY_LAUNCH_MEMORY,
  isLaunchMemory,
  isOperatorPrefs,
  launchFoldersFor,
  type LaunchMemory,
  launchRecord,
  MAX_RECENT_LAUNCH_FOLDERS,
  mergeLaunchMemory,
  normalizeLaunchFolder,
  renameLaunchNode,
  resolveOperatorPrefs,
  validateInteractiveCard,
} from '../src/index.js';

function recordLaunch(memory: LaunchMemory, nodeId: string, path: string): LaunchMemory {
  const launch = launchRecord(nodeId, path);
  return launch ? mergeLaunchMemory(memory, launch) : memory;
}
const memoryOf = (...launches: Array<[string, string]>): LaunchMemory =>
  launches.reduce<LaunchMemory>(
    (memory, [nodeId, path]) => recordLaunch(memory, nodeId, path),
    EMPTY_LAUNCH_MEMORY,
  );
const entry = (nodeId: string, path: string) => ({ nodeId, path });

test('a launch moves its folder to the front, once per machine, under one spelling', () => {
  assert.deepEqual(
    memoryOf(
      ['mini', '/srv/app'],
      ['macpro', '/srv/app'],
      ['mini', '~/dev'],
      ['mini', ' /srv/app/ '],
    ),
    {
      lastNodeId: 'mini',
      recentFolders: [
        entry('mini', '/srv/app'),
        entry('mini', '~/dev'),
        entry('macpro', '/srv/app'),
      ],
    },
  );
  assert.deepEqual(['/', '//', '~/', ' ~ ', '/a/b//'].map(normalizeLaunchFolder), [
    '/',
    '/',
    '~',
    '~',
    '/a/b',
  ]);
});

test('the list stays within its bound and drops the oldest', () => {
  const total = MAX_RECENT_LAUNCH_FOLDERS + 3;
  const memory = memoryOf(
    ...Array.from({ length: total }, (_, index): [string, string] => ['mini', `/f${index}`]),
  );
  assert.equal(memory.recentFolders.length, MAX_RECENT_LAUNCH_FOLDERS);
  assert.equal(memory.recentFolders[0]?.path, `/f${total - 1}`);
  assert.equal(memory.recentFolders.at(-1)?.path, '/f3');
  assert.ok(isLaunchMemory(memory));
});

test('a folder or machine that cannot be kept leaves the rest as it was', () => {
  const memory = memoryOf(['mini', '/srv/app']);
  for (const path of ['', 'relative', '/a\nb', `/${'a'.repeat(1024)}`])
    assert.deepEqual(
      recordLaunch(memory, 'macpro', path),
      { ...memory, lastNodeId: 'macpro' },
      JSON.stringify(path.slice(0, 20)),
    );
  assert.equal(launchRecord('not a node', '/x'), undefined);
  assert.equal(recordLaunch(memory, 'mini', '/srv/app/'), memory, 'a repeat changes nothing');
});

test('a machine offers its own folders first, then the others, each path once', () => {
  const memory = memoryOf(
    ['mini', '/shared'],
    ['mini', '/mini'],
    ['macpro', '/shared'],
    ['macpro', '/pro'],
  );
  assert.deepEqual(launchFoldersFor(memory, 'mini'), [
    entry('mini', '/mini'),
    entry('mini', '/shared'),
    entry('macpro', '/pro'),
  ]);
  assert.deepEqual(
    launchFoldersFor(memory, 'elsewhere').map((folder) => folder.path),
    ['/pro', '/shared', '/mini'],
  );
});

test('only a bounded, exact launch memory validates, and a damaged one reads as empty', () => {
  const valid = memoryOf(['mini', '/srv/app']);
  assert.ok(isOperatorPrefs({ 'launch.memory': valid }));
  assert.ok(isOperatorPrefs({ 'launch.memory': EMPTY_LAUNCH_MEMORY }));
  const folder = entry('mini', '/srv/app');
  for (const refused of [
    null,
    [],
    {},
    { ...valid, token: 'x' },
    { lastNodeId: 'mini' },
    { ...valid, lastNodeId: 7 },
    { ...valid, lastNodeId: 'a b' },
    { ...valid, lastNodeId: 'n'.repeat(129) },
    { ...valid, recentFolders: 'x' },
    { ...valid, recentFolders: [folder, folder] },
    { ...valid, recentFolders: [{ ...folder, note: 'x' }] },
    { ...valid, recentFolders: [{ ...folder, path: 'relative' }] },
    { ...valid, recentFolders: [{ ...folder, path: '/srv/app/' }] },
    { ...valid, recentFolders: [{ ...folder, nodeId: '' }] },
    {
      ...valid,
      recentFolders: Array.from({ length: MAX_RECENT_LAUNCH_FOLDERS + 1 }, (_, index) =>
        entry('mini', `/f${index}`),
      ),
    },
  ]) {
    assert.equal(isOperatorPrefs({ 'launch.memory': refused }), false, JSON.stringify(refused));
    assert.deepEqual(
      resolveOperatorPrefs({ 'launch.memory': refused })['launch.memory'],
      EMPTY_LAUNCH_MEMORY,
    );
  }
  assert.equal(
    validateInteractiveCard({
      version: 1,
      kind: 'client-setting',
      title: 'Launch elsewhere',
      setting: 'launch.memory',
      value: valid,
    }),
    null,
  );
});

test('a renamed machine keeps each folder once, in its latest place', () => {
  const memory = {
    lastNodeId: 'local',
    recentFolders: [entry('local', '/a'), entry('mini', '/a'), entry('macwork', '/a')],
  };
  assert.deepEqual(renameLaunchNode(memory, 'local', 'macwork'), {
    lastNodeId: 'macwork',
    recentFolders: [entry('macwork', '/a'), entry('mini', '/a')],
  });
});
