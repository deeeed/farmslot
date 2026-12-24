import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import { FakeControllerHost } from '../../testing/fake-controller-host.js';
import type { WorkbenchTab } from '../workbench/workbench-model.js';

import { slotItem, slotTabsFromParams, slotTool } from './slot-view-tabs.js';

const stored = new Map<string, string>();
const screen = { innerWidth: 1600, narrow: false };
const address = { hash: '#slot/a' };
const define = (name: string, value: unknown) =>
  Object.defineProperty(globalThis, name, { configurable: true, value });
define('window', {
  get innerWidth() {
    return screen.innerWidth;
  },
});
define('matchMedia', () => ({
  get matches() {
    return screen.narrow;
  },
}));
define('location', address);
define('history', {
  replaceState: (_state: unknown, _title: string, hash: string) => void (address.hash = hash),
});
define('localStorage', {
  get length() {
    return stored.size;
  },
  key: (index: number) => [...stored.keys()][index] ?? null,
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => void stored.set(key, value),
  removeItem: (key: string) => void stored.delete(key),
});
mock.module('../../utils/panel-state-scope.js', {
  namedExports: { panelStateScope: () => 'me' },
});
const { SlotLayout } = await import('./slot-view-ide.js');
const { slotViewHash } = await import('./slot-view-url-state.js');
const { hashParams } = await import('../../utils/url-state.js');
const { namedWorkbenchPosition } = await import('../workbench/workbench-panes.js');

/** A page load of `hash`, or of the address as it is. */
function arrive(slotId = 'a', hash = `#slot/${slotId}`) {
  address.hash = hash;
  const layout = new SlotLayout(new FakeControllerHost(), {
    route: 'slot',
    owner: () => ({ kind: 'slot', slotId }),
    named: () => ({
      tabs: slotTabsFromParams(hashParams()),
      position: namedWorkbenchPosition(hashParams()),
    }),
    nameable: () => true,
    known: () => true,
    label: ({ kind, ref }) => ref || kind,
    render: () => undefined,
    home: () => slotTool('files'),
    changed: () => undefined,
  });
  layout.hostUpdate();
  return layout;
}
type Layout = ReturnType<typeof arrive>;

const names = (tabs: readonly WorkbenchTab[]) =>
  tabs.map(({ kind, ref }) => (ref ? `${kind}:${ref}` : kind)).join(' ');
const seen = (layout: Layout) => names(layout.shown);
const link = (layout: Layout, slotId = 'a') =>
  slotViewHash({
    slotId,
    shown: layout.addressTabs,
    layout: layout.addressMode,
    workbench: layout.addressPosition,
  });
const file = (path: string) => slotItem('file', path);

beforeEach(() => {
  stored.clear();
  screen.innerWidth = 1600;
  screen.narrow = false;
});

test('a slot opens in IDE mode, with the files and the chat, and nothing else', () => {
  const layout = arrive();
  assert.deepEqual([layout.mode, seen(layout)], ['ide', 'files']);
  assert.deepEqual([layout.sees('panel'), layout.tools.panelTool], [true, 'session']);
  assert.equal(link(layout), '#slot/a', 'the address names no default');
  assert.equal(stored.size, 0, 'arriving saves nothing');
  screen.innerWidth = 1023;
  assert.equal(seen(arrive()), '', 'a small window starts without the sidebar');
});

test('a file opens in the editor and leaves the sidebar, the panel and the streams alone', () => {
  const layout = arrive();
  layout.open(slotTool('search'));
  layout.open(slotTool('problems'));
  layout.open(slotItem('device', 'sim'));
  layout.open(file('a.ts'));
  assert.equal(seen(layout), 'file:a.ts device:sim problems search');
  layout.close(slotTool('problems'));
  assert.deepEqual([layout.sees('panel'), layout.tools.panelTool], [true, 'session']);
  const again = arrive();
  assert.equal(seen(again), 'file:a.ts device:sim search', 'a reload keeps it');
  assert.equal(seen(arrive('b')), 'search', 'files and streams belong to the slot');
});

test('two files side by side: in the other pane, by moving a tab, or by waiting for the next', () => {
  const layout = arrive();
  const panes = () =>
    layout.editorPanes.map((pane) => `${names(pane.tabs)}${pane.focused ? '*' : ''}`);
  layout.open(file('a.ts'), true);
  assert.deepEqual(panes(), ['file:a.ts*'], 'beside nothing there is no second editor');
  layout.open(file('b.ts'), true);
  assert.deepEqual(panes(), ['file:a.ts', 'file:b.ts*']);
  layout.close(file('b.ts'));
  assert.deepEqual(panes(), ['file:a.ts*']);
  layout.split(0);
  assert.deepEqual(panes(), ['file:a.ts', '*'], 'an empty editor waits');
  layout.focus(0);
  assert.deepEqual(panes(), ['file:a.ts*'], 'and goes when it is left');
  layout.split(0);
  layout.open(file('b.ts'));
  assert.deepEqual(panes(), ['file:a.ts', 'file:b.ts*']);
  layout.open(file('c.ts'));
  layout.split(1);
  assert.deepEqual(panes(), ['file:a.ts file:c.ts*', 'file:b.ts']);
});

test('the sidebar, the panel and their sizes are the same for every slot', () => {
  const layout = arrive();
  layout.toggleTab(slotTool('changes'));
  assert.equal(seen(layout), 'changes');
  layout.toggleTab(slotTool('changes'));
  assert.equal(seen(layout), '', 'the active icon closes the sidebar');
  layout.togglePanel();
  layout.resize('sidebar', 9_999, true);
  const other = arrive('b');
  assert.deepEqual([seen(other), other.sees('panel'), other.size('sidebar')], ['', false, 600]);
  other.toggleFiles();
  assert.equal(seen(other), 'changes', 'it opens with the list it had');
  other.setPanelDock('bottom');
  assert.deepEqual([other.panelDock, other.sees('panel')], ['bottom', true]);
});

test('an address shows its items for one visit, and names what is on screen', () => {
  const layout = arrive('a', '#slot/a?file=a.ts&tab=gate&resource=sim');
  assert.equal(seen(layout), 'file:a.ts device:sim gate files');
  assert.equal(link(layout), '#slot/a?file=a.ts&resource=sim&tab=gate');
  assert.equal(seen(arrive()), 'files', 'nothing of it was saved');
  const kept = arrive('a', '#slot/a?tab=gate');
  kept.open(slotTool('changes'));
  assert.equal(seen(arrive()), 'gate changes', 'until the operator changes something');
});

test('the mode is kept, each has its own tabs, and the file on screen stays on screen', () => {
  const layout = arrive();
  layout.open(file('a.ts'));
  layout.open(slotTool('task'));
  address.hash = link(layout);
  layout.setMode('chat');
  layout.hostUpdate();
  assert.equal(address.hash, '#slot/a?file=a.ts&layout=chat');
  assert.deepEqual([layout.position, seen(layout)], ['side', 'file:a.ts']);
  layout.open(slotTool('files'));
  const again = arrive();
  assert.deepEqual([again.mode, seen(again)], ['chat', 'files'], 'the workbench of Chat mode');
  again.setMode('ide');
  again.hostUpdate();
  assert.equal(address.hash, '#slot/a');
  assert.equal(seen(again), 'file:a.ts task files');
  assert.equal(arrive('a', '#slot/a?layout=chat').mode, 'chat', 'an address can ask for one');
  assert.equal(arrive().mode, 'ide', 'for that visit');
});

test('a narrow screen shows one part, and changes nothing of the wide layout', () => {
  screen.narrow = true;
  const layout = arrive();
  assert.deepEqual([layout.area, seen(layout), link(layout)], ['panel', '', '#slot/a']);
  layout.toggleFiles();
  assert.deepEqual([layout.sees('panel'), link(layout)], [false, '#slot/a?tab=files']);
  layout.open(file('a.ts'));
  assert.equal(seen(layout), 'file:a.ts');
  layout.closeTop();
  assert.equal(layout.area, 'panel', 'closing the last file gives the chat back');
  layout.open(slotTool('search'));
  layout.closeTop();
  assert.equal(layout.area, 'panel');
  screen.narrow = false;
  assert.deepEqual([seen(arrive()), arrive().sees('panel')], ['search', true]);
});

test('the key that closes what is on top closes the file on screen', () => {
  const layout = arrive();
  layout.open(file('a.ts'));
  layout.open(file('b.ts'));
  layout.closeTop();
  assert.equal(seen(layout), 'file:a.ts files');
  layout.closeTop();
  assert.equal(layout.isOpen, false, 'without files the key belongs to what is behind');
});

test('a narrow screen lists the files of both editors in one', () => {
  const wide = arrive();
  wide.open(slotItem('file', 'a.ts'));
  wide.open(slotItem('file', 'b.ts'), true);
  assert.equal(wide.editorPanes.length, 2);

  screen.narrow = true;
  const [pane, ...others] = arrive('a', '#slot/a?file=a.ts').editorPanes;
  assert.equal(others.length, 0);
  assert.deepEqual(
    pane?.tabs.map(({ ref }) => ref),
    ['a.ts', 'b.ts'],
  );
  assert.equal(pane?.active, 'file:a.ts');
});

test('an address names a list and a tool of the panel at once', () => {
  arrive().open(slotTool('info'));
  const layout = arrive('a', '#slot/a?tab=gate');
  assert.equal(seen(layout), 'gate info');
  assert.equal(seen(arrive('a', link(layout))), 'gate info');
});

test('changing a tool keeps the file a link opened', () => {
  arrive('a', '#slot/a?file=a.ts&tab=gate').open(slotTool('search'));
  assert.equal(seen(arrive()), 'file:a.ts gate search');
});

test('an address names Branch Changes beside a tool of the panel', () => {
  const layout = arrive('a', '#slot/a?activity=changes&tab=gate');
  assert.equal(seen(layout), 'gate branch');
  assert.equal(seen(arrive('a', link(layout))), 'gate branch');
});
