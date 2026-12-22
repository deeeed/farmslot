import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import {
  EMPTY_LAUNCH_MEMORY,
  type LaunchMemory,
  type NativeSessionCatalogResult,
} from '@farmslot/protocol';
import { nativeLaunchContextKey } from '@farmslot/review-dispatch';

import type { NativeSessionViewState } from './native-session-view-state.js';

let memory: LaunchMemory = EMPTY_LAUNCH_MEMORY;
let fleet: { slots: object[] } | null = null;
let synced: Promise<void> = Promise.resolve();
const remembered: Array<[string, string]> = [];

mock.module('../../../gateway-client.js', { namedExports: { gateway: {} } });
mock.module('../../../state.js', {
  namedExports: { getState: () => ({ globalFilters: { projects: [], machines: [] }, fleet }) },
});
mock.module('../../../utils/operator-prefs.js', {
  namedExports: { operatorPrefs: { sync: () => synced } },
});
mock.module('../../../utils/launch-memory.js', {
  namedExports: {
    launchNodeId: (id: string) => (id === 'local' && fleet ? 'macwork' : id),
    readLaunchMemory: () => memory,
    rememberLaunch: async (nodeId: string, path: string) => remembered.push([nodeId, path]),
  },
});
const { dropFilledLaunch, rememberFlowLaunch, retryUnnamedLaunch, settleLaunch } =
  await import('./native-session-view-launch-memory.js');
const { chooseLaunch } = await import('./native-session-view-launch-effects.js');

const FLEET = { slots: [] };
const node = (executionNodeId: string) => ({
  executionNodeId,
  label: executionNodeId,
  homeDirectory: `/home/${executionNodeId}`,
});
const catalogOf = (...ids: string[]): NativeSessionCatalogResult => ({
  runners: [],
  executionNodes: ids.map(node),
  contexts: ids.map((id) => ({
    executionNodeId: id,
    cwd: `/repo/${id}`,
    label: id,
    slotId: `${id}-1`,
  })),
});
function hostOf(overrides: Partial<Record<keyof NativeSessionViewState, unknown>> = {}) {
  const host = {
    isConnected: true,
    busy: false,
    catalog: catalogOf('local', 'mini'),
    catalogCurrent: true,
    storageScope: 'ada',
    selectedId: '',
    initialExecutionNodeId: '',
    executionNodeId: 'local',
    cwd: '',
    customCwd: false,
    syncLaunchUrl: () => {},
    ...overrides,
  };
  // The functions under test read and write only these fields.
  Object.setPrototypeOf(host, null);
  return host as typeof host & NativeSessionViewState;
}
const target = (host: NativeSessionViewState) => [host.executionNodeId, host.cwd, host.customCwd];
const usedIn = (nodeId: string, path: string): LaunchMemory => ({
  lastNodeId: nodeId,
  recentFolders: [{ nodeId, path }],
});

beforeEach(() => {
  memory = EMPTY_LAUNCH_MEMORY;
  fleet = FLEET;
  synced = Promise.resolve();
  remembered.length = 0;
});

test('a chosen target stays, and a filled one follows the inventory only until it is current', async () => {
  memory = usedIn('mini', '/work');
  const chosen = hostOf({ cwd: '/mine', customCwd: true });
  await settleLaunch(chosen);
  assert.deepEqual(target(chosen), ['local', '/mine', true]);

  const saved = hostOf({ catalogCurrent: false });
  await settleLaunch(saved);
  assert.deepEqual(target(saved), ['mini', '/work', true]);
  Object.assign(saved, { catalog: catalogOf('local'), catalogCurrent: true });
  await settleLaunch(saved);
  assert.deepEqual(target(saved), ['local', '/repo/local', false], 'mini is gone');

  const picked = hostOf({ catalogCurrent: false });
  memory = EMPTY_LAUNCH_MEMORY;
  await settleLaunch(picked);
  chooseLaunch(picked, nativeLaunchContextKey({ executionNodeId: 'local', cwd: '/repo/local' }));
  memory = usedIn('mini', '/work');
  picked.catalogCurrent = true;
  await settleLaunch(picked);
  assert.deepEqual(target(picked), ['local', '/repo/local', false], 'picking it makes it chosen');

  memory = usedIn('macwork', '/later');
  await settleLaunch(saved);
  assert.deepEqual(target(saved), ['local', '/repo/local', false], 'a settled target stays');
});

test('nothing is filled in after the view closed or someone chose during the read', async () => {
  memory = usedIn('mini', '/work');
  for (const change of [{ isConnected: false }, { cwd: '/mine' }, { storageScope: 'bob' }]) {
    let answer!: () => void;
    synced = new Promise((resolve) => (answer = resolve));
    const host = hostOf();
    const pending = settleLaunch(host);
    Object.assign(host, change);
    answer();
    await pending;
    assert.deepEqual(target(host), ['local', change.cwd ?? '', false], JSON.stringify(change));
  }
});

test('the next person signed in never keeps a target filled in for the last one', async () => {
  memory = usedIn('mini', '/ada');
  const host = hostOf();
  await settleLaunch(host);
  // The address now names the machine filled in for ada.
  Object.assign(host, { initialExecutionNodeId: 'mini', storageScope: 'bob' });
  dropFilledLaunch(host);
  assert.deepEqual(target(host), ['local', '', false]);
  memory = usedIn('macwork', '/bob');
  await settleLaunch(host);
  assert.deepEqual(target(host), ['local', '/bob', true]);

  const chosen = hostOf({ cwd: '/mine', customCwd: true });
  await settleLaunch(chosen);
  dropFilledLaunch(chosen);
  assert.deepEqual(target(chosen), ['local', '/mine', true]);
});

test('the gateway machine is found once the fleet names it, for a memory and an address', async () => {
  fleet = null;
  memory = usedIn('macwork', '~/dev');
  const filled = hostOf({ catalog: catalogOf('air', 'local') });
  const addressed = hostOf({ executionNodeId: 'macwork', cwd: '~/x', customCwd: true });
  await Promise.all([settleLaunch(filled), settleLaunch(addressed)]);
  assert.deepEqual(target(filled), ['air', '/repo/air', false]);
  assert.deepEqual(target(addressed), ['macwork', '~/x', true]);

  fleet = FLEET;
  for (const host of [filled, addressed]) retryUnnamedLaunch(host);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(target(filled), ['local', '/home/local/dev', true]);
  assert.deepEqual(target(addressed), ['local', '/home/local/x', true]);

  addressed.cwd = '~/typing';
  await settleLaunch(addressed);
  assert.equal(addressed.cwd, '~/typing', 'text typed later is left alone');
});

test('a flow is remembered by its own slot, not the one picked meanwhile', () => {
  const host = hostOf({ executionNodeId: 'local', cwd: '/repo/local' });
  rememberFlowLaunch(host, 'mini-1');
  rememberFlowLaunch(host, 'gone-1');
  assert.deepEqual(remembered, [['mini', '/repo/mini']]);
});
