import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import {
  attachHistoryNavigation,
  buildHistoryMenuItem,
  canGoBack,
  canGoForward,
  goBack,
  goForward,
  handleAppCommand,
  handleSwipe,
  HISTORY_BACK_MENU_ID,
  HISTORY_FORWARD_MENU_ID,
  updateHistoryMenuState,
} from '../src/navigation-history.mjs';

function createHistoryState(entries = ['#fleet'], index = 0) {
  let cursor = index;
  const list = [...entries];
  return {
    entries: list,
    current: () => list[cursor],
    canGoBack: () => cursor > 0,
    canGoForward: () => cursor < list.length - 1,
    goBack: () => {
      if (cursor > 0) cursor -= 1;
    },
    goForward: () => {
      if (cursor < list.length - 1) cursor += 1;
    },
    push: (entry) => {
      list.splice(cursor + 1);
      list.push(entry);
      cursor = list.length - 1;
    },
  };
}

function createWindowFixture({ entries = ['#fleet'], index = 0, mode = 'navigationHistory' } = {}) {
  const history = createHistoryState(entries, index);
  let windowDestroyed = false;
  let contentsDestroyed = false;

  const webContents = new EventEmitter();
  webContents.isDestroyed = () => contentsDestroyed;
  if (mode === 'navigationHistory') {
    webContents.navigationHistory = {
      canGoBack: history.canGoBack,
      canGoForward: history.canGoForward,
      goBack: history.goBack,
      goForward: history.goForward,
    };
  } else if (mode === 'legacy') {
    webContents.canGoBack = history.canGoBack;
    webContents.canGoForward = history.canGoForward;
    webContents.goBack = history.goBack;
    webContents.goForward = history.goForward;
  }

  const win = new EventEmitter();
  win.webContents = webContents;
  win.isDestroyed = () => windowDestroyed;

  return {
    win,
    webContents,
    history,
    destroyWindow: () => {
      windowDestroyed = true;
    },
    destroyContents: () => {
      contentsDestroyed = true;
    },
  };
}

function createMenuFixture() {
  const items = new Map([
    [HISTORY_BACK_MENU_ID, { id: HISTORY_BACK_MENU_ID, enabled: false }],
    [HISTORY_FORWARD_MENU_ID, { id: HISTORY_FORWARD_MENU_ID, enabled: false }],
  ]);
  return {
    items,
    getMenuItemById: (id) => items.get(id) ?? null,
  };
}

test('queries and triggers Electron 44 webContents.navigationHistory', () => {
  const { win, webContents, history } = createWindowFixture({
    entries: ['#native', '#drops', '#runs'],
    index: 1,
    mode: 'navigationHistory',
  });

  assert.equal(canGoBack(win), true);
  assert.equal(canGoForward(webContents), true);

  assert.equal(goBack(win), true);
  assert.equal(history.current(), '#native');
  assert.equal(canGoBack(win), false);
  assert.equal(goBack(win), false);

  assert.equal(goForward(webContents), true);
  assert.equal(history.current(), '#drops');
  assert.equal(goForward(win), true);
  assert.equal(history.current(), '#runs');
  assert.equal(canGoForward(win), false);
  assert.equal(goForward(win), false);
});

test('falls back to legacy webContents canGoBack/goBack methods', () => {
  const { win, history } = createWindowFixture({
    entries: ['#native', '#drops'],
    index: 1,
    mode: 'legacy',
  });

  assert.equal(canGoBack(win), true);
  assert.equal(canGoForward(win), false);
  assert.equal(goBack(win), true);
  assert.equal(history.current(), '#native');
  assert.equal(canGoForward(win), true);
  assert.equal(goForward(win), true);
  assert.equal(history.current(), '#drops');
});

test('guards null, missing methods, destroyed window, and destroyed webContents', () => {
  assert.equal(canGoBack(null), false);
  assert.equal(canGoForward(undefined), false);
  assert.equal(goBack(null), false);
  assert.equal(goForward(undefined), false);

  const empty = createWindowFixture({ mode: 'none' });
  assert.equal(canGoBack(empty.win), false);
  assert.equal(canGoForward(empty.win), false);
  assert.equal(goBack(empty.win), false);
  assert.equal(goForward(empty.win), false);

  const destroyedWin = createWindowFixture({ entries: ['#a', '#b'], index: 1 });
  destroyedWin.destroyWindow();
  assert.equal(canGoBack(destroyedWin.win), false);
  assert.equal(goBack(destroyedWin.win), false);

  const destroyedContents = createWindowFixture({ entries: ['#a', '#b'], index: 1 });
  destroyedContents.destroyContents();
  assert.equal(canGoBack(destroyedContents.win), false);
  assert.equal(canGoBack(destroyedContents.webContents), false);
  assert.equal(goBack(destroyedContents.win), false);

  const menu = createMenuFixture();
  menu.items.get(HISTORY_BACK_MENU_ID).enabled = true;
  menu.items.get(HISTORY_FORWARD_MENU_ID).enabled = true;
  updateHistoryMenuState(menu, destroyedWin.win);
  assert.equal(menu.items.get(HISTORY_BACK_MENU_ID).enabled, false);
  assert.equal(menu.items.get(HISTORY_FORWARD_MENU_ID).enabled, false);
});

test('buildHistoryMenuItem defines History menu accelerators and delegates clicks to focused window', () => {
  const primary = createWindowFixture({ entries: ['#native', '#drops'], index: 1 });
  const focused = createWindowFixture({ entries: ['#runs', '#plan'], index: 1 });

  const menuTemplate = buildHistoryMenuItem(() => primary.win);
  assert.equal(menuTemplate.label, 'History');
  assert.equal(menuTemplate.submenu.length, 2);

  const [backItem, forwardItem] = menuTemplate.submenu;
  assert.equal(backItem.id, HISTORY_BACK_MENU_ID);
  assert.equal(backItem.label, 'Back');
  assert.equal(backItem.accelerator, 'CmdOrCtrl+[');
  assert.equal(backItem.enabled, true);

  assert.equal(forwardItem.id, HISTORY_FORWARD_MENU_ID);
  assert.equal(forwardItem.label, 'Forward');
  assert.equal(forwardItem.accelerator, 'CmdOrCtrl+]');
  assert.equal(forwardItem.enabled, false);

  // Clicking with an explicit focused BrowserWindow targets that window.
  backItem.click(backItem, focused.win);
  assert.equal(focused.history.current(), '#runs');
  assert.equal(primary.history.current(), '#drops');

  // Clicking without a browserWindow argument falls back to the getter target.
  backItem.click();
  assert.equal(primary.history.current(), '#native');
  forwardItem.click();
  assert.equal(primary.history.current(), '#drops');
});

test('updateHistoryMenuState syncs enabled flags from webContents or BrowserWindow', () => {
  const menu = createMenuFixture();
  const { win, webContents, history } = createWindowFixture({
    entries: ['#native', '#drops'],
    index: 1,
  });

  updateHistoryMenuState(menu, webContents);
  assert.equal(menu.items.get(HISTORY_BACK_MENU_ID).enabled, true);
  assert.equal(menu.items.get(HISTORY_FORWARD_MENU_ID).enabled, false);

  history.goBack();
  updateHistoryMenuState(menu, win);
  assert.equal(menu.items.get(HISTORY_BACK_MENU_ID).enabled, false);
  assert.equal(menu.items.get(HISTORY_FORWARD_MENU_ID).enabled, true);

  // Missing menu is a safe no-op.
  updateHistoryMenuState(null, win);
});

test('handleAppCommand and handleSwipe map backward/forward inputs cleanly', () => {
  const { win, history } = createWindowFixture({
    entries: ['#native', '#drops', '#runs'],
    index: 1,
  });

  assert.equal(handleAppCommand(win, 'browser-backward'), true);
  assert.equal(history.current(), '#native');
  assert.equal(handleAppCommand(win, 'browser-forward'), true);
  assert.equal(history.current(), '#drops');
  assert.equal(handleAppCommand(win, 'browser-refresh'), false);

  assert.equal(handleSwipe(win, 'right'), true);
  assert.equal(history.current(), '#runs');
  assert.equal(handleSwipe(win, 'left'), true);
  assert.equal(history.current(), '#drops');
  assert.equal(handleSwipe(win, 'up'), false);
  assert.equal(handleSwipe(win, 'down'), false);
});

test('attachHistoryNavigation syncs menu on navigation/focus/show/closed and wires app-command & swipe', () => {
  const menu = createMenuFixture();
  const { win, webContents, history } = createWindowFixture({
    entries: ['#native'],
    index: 0,
  });

  const detach = attachHistoryNavigation(win, () => menu);
  assert.equal(menu.items.get(HISTORY_BACK_MENU_ID).enabled, false);
  assert.equal(menu.items.get(HISTORY_FORWARD_MENU_ID).enabled, false);

  history.push('#drops');
  webContents.emit('did-navigate-in-page', {}, 'http://127.0.0.1/cc/#drops', true);
  assert.equal(menu.items.get(HISTORY_BACK_MENU_ID).enabled, true);
  assert.equal(menu.items.get(HISTORY_FORWARD_MENU_ID).enabled, false);

  win.emit('app-command', {}, 'browser-backward');
  assert.equal(history.current(), '#native');
  webContents.emit('did-navigate', {}, 'http://127.0.0.1/cc/#native');
  assert.equal(menu.items.get(HISTORY_BACK_MENU_ID).enabled, false);
  assert.equal(menu.items.get(HISTORY_FORWARD_MENU_ID).enabled, true);

  win.emit('swipe', {}, 'right');
  assert.equal(history.current(), '#drops');
  win.emit('focus');
  assert.equal(menu.items.get(HISTORY_BACK_MENU_ID).enabled, true);
  assert.equal(menu.items.get(HISTORY_FORWARD_MENU_ID).enabled, false);

  win.emit('swipe', {}, 'left');
  assert.equal(history.current(), '#native');
  win.emit('show');
  assert.equal(menu.items.get(HISTORY_BACK_MENU_ID).enabled, false);
  assert.equal(menu.items.get(HISTORY_FORWARD_MENU_ID).enabled, true);

  win.emit('closed');
  assert.equal(menu.items.get(HISTORY_BACK_MENU_ID).enabled, false);
  assert.equal(menu.items.get(HISTORY_FORWARD_MENU_ID).enabled, false);

  detach();
  win.emit('swipe', {}, 'right');
  assert.equal(history.current(), '#native');
});
