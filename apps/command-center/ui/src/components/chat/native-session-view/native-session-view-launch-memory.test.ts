import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import {
  EMPTY_LAUNCH_MEMORY,
  type LaunchMemory,
  type NativeSessionCatalogResult,
} from '@farmslot/protocol';
import { nativeLaunchContextKey } from '@farmslot/review-dispatch';

import { litBindings, litText } from '../../../testing/lit-text.js';

import type { NativeSessionViewState } from './native-session-view-state.js';

let memory: LaunchMemory = EMPTY_LAUNCH_MEMORY;
let fleet: { slots: object[] } | null = null;
let machines: string[] = [];
let synced: Promise<void> = Promise.resolve();
const remembered: Array<[string, string]> = [];

mock.module('../../../gateway-client.js', { namedExports: { gateway: {} } });
mock.module('../../../state.js', {
  namedExports: { getState: () => ({ globalFilters: { projects: [], machines }, fleet }) },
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
const { renderLaunchNodeButtons } = await import('./native-session-view-launch-choices.js');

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
    unavailableNodes: [],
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
  machines = [];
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

/** The node buttons as text: `*` is the chosen one, `!` one that cannot be pressed. */
function nodeButtons(host: NativeSessionViewState) {
  const control = renderLaunchNodeButtons(host);
  const pressed = litBindings(control, 'aria-pressed=');
  const disabled = litBindings(control, '?disabled=');
  const ids = litBindings(control, 'data-choice-value=');
  const clicks = litBindings(control, '@click=');
  return {
    text: litText(control).replace(/\s+/g, ' '),
    shown: ids.map(
      (id, at) => `${id}${pressed[at] === 'true' ? '*' : ''}${disabled[at] ? '!' : ''}`,
    ),
    press(id: string) {
      const click = clicks[ids.indexOf(id)];
      assert.ok(typeof click === 'function', id);
      Reflect.apply(click, undefined, []);
    },
  };
}

test('a node button switches in one press, to the folder last used there or its first choice', () => {
  let synced = 0;
  const host = hostOf({
    catalog: catalogOf('local', 'mini', 'biggy'),
    cwd: '/typed',
    customCwd: true,
    syncLaunchUrl: () => (synced += 1),
  });
  memory = {
    lastNodeId: 'macwork',
    recentFolders: [
      { nodeId: 'macwork', path: '/repo/local' },
      { nodeId: 'mini', path: '~/work' },
    ],
  };
  const buttons = nodeButtons(host);
  assert.deepEqual(buttons.shown, ['biggy', 'local*', 'mini']);
  assert.match(buttons.text, /macwork/, "the gateway's own machine by name");

  buttons.press('local');
  assert.deepEqual(target(host), ['local', '/typed', true], 'the chosen node keeps its folder');
  buttons.press('mini');
  assert.deepEqual(target(host), ['mini', '/home/mini/work', true]);
  assert.deepEqual(nodeButtons(host).shown, ['biggy', 'local', 'mini*']);
  buttons.press('local');
  assert.deepEqual(target(host), ['local', '/repo/local', false], 'a workspace used before');
  buttons.press('biggy');
  assert.deepEqual(target(host), ['biggy', '/repo/biggy', false], 'nothing used there yet');
  assert.equal(synced, 4, 'each press is in the address');
});

test('node buttons: an unavailable node is disabled with its reason, one node needs none', () => {
  const host = hostOf({
    unavailableNodes: [{ executionNodeId: 'mini', message: 'Lost connection' }],
  });
  const buttons = nodeButtons(host);
  assert.deepEqual(buttons.shown, ['local*', 'mini!']);
  assert.match(buttons.text, /title=Lost connection/);
  assert.match(buttons.text, /mini <small class="choice-hint">unavailable/);
  assert.deepEqual(nodeButtons(hostOf({ busy: true })).shown, ['local*!', 'mini!']);
  assert.deepEqual(nodeButtons(hostOf({ catalog: catalogOf('local') })).shown, []);
});

test('node buttons: a node that left with its folders stays as a disabled button', () => {
  const unavailableNodes = [{ executionNodeId: 'mini', message: 'Not connected' }];
  const catalog = catalogOf('local', 'biggy');
  const host = hostOf({ catalog, unavailableNodes });
  assert.deepEqual(nodeButtons(host).shown, ['biggy', 'local*', 'mini!']);
  assert.match(nodeButtons(host).text, /title=Not connected/);
  machines = ['local', 'biggy'];
  assert.deepEqual(nodeButtons(host).shown, ['biggy', 'local*'], 'the machine filter hides it');
  machines = ['mini'];
  assert.deepEqual(nodeButtons(host).shown, ['mini!'], 'only the offline machine is asked for');
  const kept = catalogOf('local', 'mini');
  Object.assign(kept.executionNodes?.[1] ?? {}, { unavailableReason: 'Not connected' });
  assert.deepEqual(
    nodeButtons(hostOf({ catalog: kept })).shown,
    ['mini!'],
    'also while the catalog still has it',
  );
  machines = [];
  const twoGone = [...unavailableNodes, { executionNodeId: 'biggy', message: 'Not connected' }];
  assert.deepEqual(
    nodeButtons(hostOf({ catalog: catalogOf(), unavailableNodes: twoGone })).shown,
    ['biggy!', 'mini!'],
    'each is listed once',
  );
});

test('the machine listed by name is the chosen one while `local` is hidden behind it', () => {
  const catalog = catalogOf('local', 'macwork', 'mini');
  for (const row of catalog.executionNodes ?? []) row.homeDirectory = '/home/me';
  for (const context of catalog.contexts.slice(0, 2))
    Object.assign(context, { cwd: '/repo/one', slotId: 'one-1' });
  assert.deepEqual(nodeButtons(hostOf({ catalog, cwd: '/repo/one' })).shown, ['macwork*', 'mini']);
});
