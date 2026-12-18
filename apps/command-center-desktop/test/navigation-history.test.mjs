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
  handleSwipe,
  HISTORY_BACK_MENU_ID,
  HISTORY_FORWARD_MENU_ID,
  updateHistoryMenuState,
} from '../src/navigation-history.mjs';

function createWindowFixture({ entries = ['#fleet'], index = 0, withHistory = true } = {}) {
  let cursor = index;
  const list = [...entries];
  let windowDestroyed = false;
  let contentsDestroyed = false;

  const history = {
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

  const webContents = new EventEmitter();
  webContents.isDestroyed = () => contentsDestroyed;
  if (withHistory) {
    webContents.navigationHistory = {
      canGoBack: history.canGoBack,
      canGoForward: history.canGoForward,
      goBack: history.goBack,
      goForward: history.goForward,
    };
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

test('queries and traverses Electron navigationHistory and guards destroyed targets', () => {
  const { win, webContents, history } = createWindowFixture({
    entries: ['#native', '#drops', '#runs'],
    index: 1,
  });

  assert.equal(canGoBack(win), true);
  assert.equal(canGoForward(webContents), true);
  assert.equal(goBack(win), true);
  assert.equal(history.current(), '#native');
  assert.equal(goBack(win), false);

  assert.equal(goForward(webContents), true);
  assert.equal(goForward(win), true);
  assert.equal(history.current(), '#runs');
  assert.equal(goForward(win), false);

  assert.equal(canGoBack(null), false);
  assert.equal(goForward(undefined), false);

  const missingHistory = createWindowFixture({ withHistory: false });
  assert.equal(canGoBack(missingHistory.win), false);
  assert.equal(goBack(missingHistory.win), false);

  const destroyedWin = createWindowFixture({ entries: ['#a', '#b'], index: 1 });
  destroyedWin.destroyWindow();
  assert.equal(canGoBack(destroyedWin.win), false);
  assert.equal(goBack(destroyedWin.win), false);

  const destroyedContents = createWindowFixture({ entries: ['#a', '#b'], index: 1 });
  destroyedContents.destroyContents();
  assert.equal(canGoBack(destroyedContents.win), false);
  assert.equal(goBack(destroyedContents.webContents), false);
});

test('buildHistoryMenuItem exposes accelerators and targets focused window on click', () => {
  const primary = createWindowFixture({ entries: ['#native', '#drops'], index: 1 });
  const focused = createWindowFixture({ entries: ['#runs', '#plan'], index: 1 });

  const menuTemplate = buildHistoryMenuItem(() => primary.win);
  assert.equal(menuTemplate.label, 'History');
  const [backItem, forwardItem] = menuTemplate.submenu;
  assert.equal(backItem.id, HISTORY_BACK_MENU_ID);
  assert.equal(backItem.accelerator, 'CmdOrCtrl+[');
  assert.equal(backItem.enabled, true);
  assert.equal(forwardItem.id, HISTORY_FORWARD_MENU_ID);
  assert.equal(forwardItem.accelerator, 'CmdOrCtrl+]');
  assert.equal(forwardItem.enabled, false);

  backItem.click(backItem, focused.win);
  assert.equal(focused.history.current(), '#runs');
  assert.equal(primary.history.current(), '#drops');

  backItem.click();
  assert.equal(primary.history.current(), '#native');
  forwardItem.click();
  assert.equal(primary.history.current(), '#drops');
});

test('handleSwipe and attachHistoryNavigation sync menu state on navigation/focus/show/closed', () => {
  const menu = createMenuFixture();
  const { win, webContents, history } = createWindowFixture({ entries: ['#native'], index: 0 });

  assert.equal(handleSwipe(win, 'up'), false);
  assert.equal(handleSwipe(win, 'down'), false);

  const detach = attachHistoryNavigation(win, () => menu);
  assert.equal(menu.items.get(HISTORY_BACK_MENU_ID).enabled, false);
  assert.equal(menu.items.get(HISTORY_FORWARD_MENU_ID).enabled, false);

  history.push('#drops');
  webContents.emit('did-navigate-in-page', {}, 'http://127.0.0.1/cc/#drops', true);
  assert.equal(menu.items.get(HISTORY_BACK_MENU_ID).enabled, true);
  assert.equal(menu.items.get(HISTORY_FORWARD_MENU_ID).enabled, false);

  win.emit('swipe', {}, 'left');
  assert.equal(history.current(), '#native');
  webContents.emit('did-navigate', {}, 'http://127.0.0.1/cc/#native');
  assert.equal(menu.items.get(HISTORY_BACK_MENU_ID).enabled, false);
  assert.equal(menu.items.get(HISTORY_FORWARD_MENU_ID).enabled, true);

  win.emit('swipe', {}, 'right');
  assert.equal(history.current(), '#drops');
  win.emit('focus');
  assert.equal(menu.items.get(HISTORY_BACK_MENU_ID).enabled, true);

  win.emit('show');
  updateHistoryMenuState(null, win);

  win.emit('closed');
  assert.equal(menu.items.get(HISTORY_BACK_MENU_ID).enabled, false);
  assert.equal(menu.items.get(HISTORY_FORWARD_MENU_ID).enabled, false);

  detach();
  win.emit('swipe', {}, 'left');
  assert.equal(history.current(), '#drops');
});
