import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import { buildEditMenuItem, FIND_ACTIONS, FIND_CHANNEL, sendFind } from '../src/app-menus.mjs';

function windowFixture({ destroyed = false } = {}) {
  const sent = [];
  return {
    sent,
    webContents: { isDestroyed: () => destroyed, send: (...args) => sent.push(args) },
  };
}

test('the Edit menu keeps its editing roles and adds the three find keys', () => {
  const edit = buildEditMenuItem(() => null);
  const roles = edit.submenu.filter((item) => item.role).map((item) => item.role);
  for (const role of ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']) {
    assert.ok(roles.includes(role), role);
  }
  const find = edit.submenu.find((item) => item.label === 'Find');
  assert.deepEqual(
    find.submenu.map((item) => item.accelerator),
    ['CmdOrCtrl+F', 'CmdOrCtrl+G', 'CmdOrCtrl+Shift+G'],
  );
});

test('each find item sends its action to the window it was chosen in, else the focused one', () => {
  const focused = windowFixture();
  const chosen = windowFixture();
  const [open, next, previous] = buildEditMenuItem(() => focused).submenu.find(
    (item) => item.label === 'Find',
  ).submenu;
  open.click(null, chosen);
  next.click(null, undefined);
  previous.click(null, undefined);
  assert.deepEqual(chosen.sent, [[FIND_CHANNEL, 'open']]);
  assert.deepEqual(focused.sent, [
    [FIND_CHANNEL, 'next'],
    [FIND_CHANNEL, 'previous'],
  ]);
});

test('a closed window or none gets nothing', () => {
  const closed = windowFixture({ destroyed: true });
  assert.equal(sendFind(closed, 'open'), false);
  assert.deepEqual(closed.sent, []);
  assert.equal(sendFind(null, 'open'), false);
});

test('the preload passes only known find actions to the page, until it unsubscribes', () => {
  const listeners = new Map();
  let bridge;
  runInNewContext(readFileSync(new URL('../src/preload.cjs', import.meta.url), 'utf8'), {
    location: { pathname: '/cc/', hash: '' },
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, api) => (bridge = api) },
      ipcRenderer: {
        on: (channel, callback) => listeners.set(channel, callback),
        removeListener: (channel, callback) => {
          if (listeners.get(channel) === callback) listeners.delete(channel);
        },
      },
    }),
  });
  const received = [];
  const stop = bridge.onFind((action) => received.push(action));
  const handler = listeners.get(FIND_CHANNEL);
  for (const action of [...FIND_ACTIONS, 'close', 42, undefined]) handler({}, action);
  assert.deepEqual(received, FIND_ACTIONS);
  stop();
  assert.equal(listeners.has(FIND_CHANNEL), false);
});
