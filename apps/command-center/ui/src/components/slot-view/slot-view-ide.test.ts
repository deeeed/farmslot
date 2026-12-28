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

/** A page load of `hash`, or of the address as it is. */
function arrive(slotId = 'a', hash = `#slot/${slotId}`) {
  address.hash = hash;
  const layout = new SlotLayout(new FakeControllerHost(), {
    route: 'slot',
    owner: () => ({ kind: 'slot', slotId }),
    named: () => ({ tabs: slotTabsFromParams(hashParams()), position: '' }),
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
const link = (layout: Layout, slotId = 'a') => slotViewHash({ slotId, shown: layout.addressTabs });
const file = (path: string) => slotItem('file', path);

beforeEach(() => {
  stored.clear();
  screen.innerWidth = 1600;
  screen.narrow = false;
});

test('a slot opens with the files and the chat, and nothing else', () => {
  const layout = arrive();
  assert.equal(seen(layout), 'files');
  assert.deepEqual([layout.sees('chat'), layout.sees('panel')], [true, false]);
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
  assert.deepEqual([layout.sees('chat'), layout.sees('panel')], [true, false]);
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
  layout.toggleChat();
  layout.togglePanel();
  layout.resize('sidebar', 9_999, true);
  const other = arrive('b');
  assert.deepEqual([other.sees('chat'), other.sees('panel')], [false, true]);
  assert.deepEqual([seen(other), other.size('sidebar')], ['task', 600]);
  other.toggleFiles();
  assert.equal(seen(other), 'task changes', 'it opens with the list it had');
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

test('an address or a saved choice of the former Chat layout shows the one there is', () => {
  const key = 'farmslot:workbench-prefs:v1:me';
  stored.set(key, JSON.stringify({ 'slot-ide': { choices: { mode: 'chat', dock: 'left' } } }));
  const layout = arrive('a', '#slot/a?layout=chat&workbench=split&file=a.ts&tab=task');
  assert.equal(seen(layout), 'file:a.ts task files');
  assert.deepEqual(
    [layout.sees('chat'), layout.sees('panel'), layout.panelDock],
    [true, true, 'left'],
  );
  assert.equal(link(layout), '#slot/a?file=a.ts&tab=task', 'and the address drops the names');
});

test('the chat docks left, right or below, each with its own size, for every slot', () => {
  const layout = arrive();
  assert.equal(layout.panelDock, 'right');
  layout.setPanelDock('left');
  layout.resize('left', 520, true);
  const other = arrive('b');
  assert.deepEqual([other.panelDock, other.size('left'), other.size('right')], ['left', 520, 440]);
  other.toggleChat();
  other.setPanelDock('bottom');
  assert.deepEqual([other.panelDock, other.sees('chat')], ['bottom', true], 'docking shows it');
  assert.equal(arrive().panelDock, 'bottom');
});

test('beside the editor the chat and the panel open and close on their own', () => {
  const layout = arrive();
  const open = (of = layout) => (['chat', 'panel'] as const).filter((area) => of.sees(area)).join();
  layout.togglePanel();
  assert.equal(open(), 'chat,panel');
  layout.open(slotTool('task'));
  assert.deepEqual([open(), layout.tools.panelTool], ['chat,panel', 'task']);
  assert.equal(open(arrive()), 'chat,panel', 'both after a reload');
  layout.toggleChat();
  assert.equal(open(), 'panel');
  assert.equal(open(arrive()), 'panel', 'the panel alone after a reload');
  layout.toggleChat();
  layout.togglePanel();
  assert.equal(open(arrive()), 'chat');
  assert.equal(seen(layout), 'files', 'a closed panel shows no tool');
});

test('docked below the chat is a tab of the panel, which gets its tool back when it leaves', () => {
  const layout = arrive();
  const state = () => [layout.sees('chat'), layout.sees('panel'), layout.tools.panelTool];
  layout.open(slotTool('task'));
  layout.setPanelDock('bottom');
  assert.deepEqual(state(), [true, true, 'session'], 'the chat is on screen');
  layout.setPanelDock('left');
  assert.deepEqual(state(), [true, true, 'task']);
  layout.togglePanel();
  layout.setPanelDock('bottom');
  layout.setPanelDock('right');
  assert.deepEqual(state(), [true, false, 'task'], 'a closed panel stays closed');
  layout.setPanelDock('bottom');
  layout.open(slotTool('problems'));
  assert.deepEqual(state(), [false, true, 'problems']);
  layout.setPanelDock('right');
  assert.deepEqual(state(), [true, true, 'problems'], 'the chat leaves the tool where it is');
});

test('the panel starts with Task, and the address names what it shows', () => {
  const layout = arrive();
  layout.togglePanel();
  assert.equal(seen(layout), 'task files');
  assert.equal(link(layout), '#slot/a?tab=task');
  stored.clear();
  assert.equal(seen(arrive('a', link(layout))), 'task files', 'for whoever opens it');
});

test('the tool the panel had is back after the chat was docked with it', () => {
  const linked = arrive('a', '#slot/a?tab=problems');
  linked.setPanelDock('bottom');
  linked.setPanelDock('right');
  assert.equal(seen(linked), 'problems files', 'also one a link opened');
  linked.setPanelDock('bottom');
  const reloaded = arrive();
  assert.equal(reloaded.tools.panelTool, 'session');
  reloaded.setPanelDock('left');
  assert.equal(reloaded.tools.panelTool, 'problems', 'and after a reload');
});

test('a wide app sidebar never takes the chat away: the other parts take turns beside it', () => {
  const room = (width: number, hash?: string) => {
    const layout = arrive('a', hash);
    Reflect.set(layout, 'width', width);
    return layout;
  };
  const parts = (layout: Layout) =>
    (['sidebar', 'editor', 'streams', 'panel', 'chat'] as const)
      .filter((area) => layout.sees(area))
      .join();
  // 1440px less a sidebar of 420px has room for all of it.
  assert.equal(parts(room(1020, '#slot/a?tab=diff')), 'sidebar,editor,chat');

  const layout = room(680, '#slot/a?tab=diff');
  assert.deepEqual([layout.narrow, layout.tight], [false, true]);
  assert.deepEqual([parts(layout), seen(layout)], ['sidebar,chat', 'branch']);
  assert.equal(layout.noticeInEditor, false, 'the notice shows without the editor');
  layout.open(file('a.ts'));
  assert.equal(parts(layout), 'editor,chat', 'a file takes the place of the list');
  assert.equal(layout.noticeInEditor, true);
  layout.open(slotItem('device', 'sim'));
  assert.equal(parts(layout), 'streams,chat');
  layout.choosePanelTool('task');
  assert.equal(parts(layout), 'streams,panel,chat', 'the panel opens below what is there');
  layout.toggleFiles();
  assert.equal(parts(layout), 'sidebar,chat', 'and gives way to a list');
  layout.choosePanelTool('problems');
  assert.equal(parts(layout), 'editor,panel,chat', 'a tool takes the place of the list');
  layout.togglePanel();
  assert.equal(parts(layout), 'editor,chat');
  layout.setPanelDock('bottom');
  assert.equal(parts(layout), 'sidebar,editor,panel,chat', 'above the chat there is room');
  layout.setPanelDock('left');
  assert.equal(parts(layout), 'editor,chat');
  layout.toggleChat();
  assert.equal(parts(layout), 'sidebar,editor', 'and without it');
  layout.toggleChat();
  assert.equal(parts(layout), 'editor,chat');
  assert.equal(parts(room(480, '#slot/a?tab=diff')), 'sidebar', 'only one fits');
});

test('a file outside the checkout has a tab that no address names', () => {
  const layout = arrive();
  layout.open(slotItem('external-file', '/tmp/run.log', true));
  assert.equal(seen(layout), 'external-file:/tmp/run.log files');
  assert.equal(link(layout), '#slot/a');
  assert.equal(seen(arrive()), 'external-file:/tmp/run.log files', 'a reload keeps it');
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
  assert.deepEqual([seen(arrive()), arrive().sees('chat')], ['search', true]);
  assert.equal(arrive().sees('panel'), false);
});

test('a narrow screen starts with the chat unless the panel beside it is open on a tool', () => {
  const first = () => {
    screen.narrow = true;
    const { panelTool } = arrive().tools;
    screen.narrow = false;
    return panelTool;
  };
  const layout = arrive();
  layout.toggleFiles();
  assert.equal(first(), 'session', 'a tool nobody chose is not saved');
  layout.open(slotTool('problems'));
  assert.equal(first(), 'problems');
  layout.togglePanel();
  assert.equal(first(), 'session');
  layout.togglePanel();
  assert.equal(layout.tools.panelTool, 'problems', 'the wide layout remembers it');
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
