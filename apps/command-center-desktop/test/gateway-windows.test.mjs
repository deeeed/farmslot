import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildGatewayMenuItem } from '../src/app-menus.mjs';
import { combineAttention, createGatewayWindows, windowSlot } from '../src/gateway-windows.mjs';
import { assertTrustedSender, contentSecurityPolicyForConnection } from '../src/security.mjs';
import { startUiServer } from '../src/server.mjs';
import { guardSession } from '../src/session-guard.mjs';

const ORIGIN = 'http://127.0.0.1:4100';

/** A window as the registry sees it, with the app's own sender check. */
function fixture(slot) {
  const mainFrame = { url: `${ORIGIN}/cc/#home` };
  const webContents = { mainFrame };
  const browserWindow = { isDestroyed: () => false, webContents };
  return {
    slot,
    event: { sender: webContents, senderFrame: mainFrame },
    getBrowserWindow: () => browserWindow,
    assertSender: (event) => assertTrustedSender(event, browserWindow, ORIGIN),
  };
}

test('each open window has storage of its own, and the first keeps the app one', async () => {
  const windows = createGatewayWindows('/data');
  const [first, second, third] = await Promise.all(
    [1, 2, 3].map(() => windows.add(async (slot) => fixture(slot))),
  );
  assert.deepEqual(first.slot, windowSlot('/data', 1));
  assert.equal(first.slot.partition, 'persist:command-center');
  assert.equal(first.slot.directory, '/data');
  assert.equal(new Set([first, second, third].map(({ slot }) => slot.partition)).size, 3);
  assert.equal(new Set([first, second, third].map(({ slot }) => slot.directory)).size, 3);
  windows.remove(second);
  // Its server is still closing: the slot is not free yet.
  assert.equal((await windows.add(async (slot) => fixture(slot))).slot.number, 4);
  windows.release(second);
  assert.equal((await windows.add(async (slot) => fixture(slot))).slot.number, 2);
  await assert.rejects(windows.add(() => Promise.reject(new Error('port in use'))));
  assert.equal((await windows.add(async (slot) => fixture(slot))).slot.number, 5);
});

test('a request is answered for the window that sent it, and a stranger is refused', async () => {
  const windows = createGatewayWindows('/data');
  const first = await windows.add(async (slot) => fixture(slot));
  const second = await windows.add(async (slot) => fixture(slot));
  assert.equal(windows.ofSender(first.event), first);
  assert.equal(windows.ofSender(second.event), second);
  assert.throws(() => windows.ofSender(fixture(null).event), /Untrusted desktop request/);
  assert.throws(
    () => windows.ofSender({ ...first.event, senderFrame: second.event.senderFrame }),
    /Untrusted desktop request/,
  );
  windows.remove(second);
  assert.throws(() => windows.ofSender(second.event), /Untrusted desktop request/);
});

test('links and menus act on the window used last, else the first', async () => {
  const windows = createGatewayWindows('/data');
  assert.equal(windows.current(), null);
  const first = await windows.add(async (slot) => fixture(slot));
  const second = await windows.add(async (slot) => fixture(slot));
  assert.equal(windows.current(), first);
  windows.focus(second);
  assert.equal(windows.current(), second);
  windows.remove(second);
  windows.focus(second);
  assert.equal(windows.current(), first);
});

test('the menu bar adds up the decisions of every connected gateway', () => {
  const entry = (name, connected, ready, decisions) => ({
    name,
    attention: { connected, ready, decisions },
  });
  assert.deepEqual(combineAttention([entry('dev', true, true, 2)]).labels, ['2 pending decisions']);
  const both = combineAttention([entry('dev', true, true, 2), entry('mini', true, true, 1)]);
  assert.equal(both.badge, '3');
  assert.deepEqual(both.labels, ['dev: 2 pending decisions', 'mini: 1 pending decision']);
  const oneDown = combineAttention([entry('dev', false, false, 0), entry('mini', true, true, 1)]);
  assert.equal(oneDown.badge, '1');
  assert.deepEqual(oneDown.labels, ['dev: Gateway disconnected', 'mini: 1 pending decision']);
});

test('two windows are served from different origins, each with the policy of its gateway', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'farmslot-windows-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ui = join(directory, 'ui');
  await mkdir(ui);
  await writeFile(join(ui, 'index.html'), 'ui');
  const serve = async (number, url) => {
    const server = await startUiServer(ui, ui, windowSlot(directory, number).directory, () =>
      contentSecurityPolicyForConnection({ url }),
    );
    t.after(() => server.close());
    const response = await fetch(`${server.origin}/cc/`);
    return { origin: server.origin, csp: response.headers.get('content-security-policy') };
  };
  const first = await serve(1, 'wss://dev.example/ws');
  const second = await serve(2, 'wss://mini.example/ws');
  assert.notEqual(first.origin, second.origin);
  assert.match(first.csp, /frame-src 'self' https:\/\/dev\.example;/);
  assert.match(second.csp, /frame-src 'self' https:\/\/mini\.example;/);
});

test('the Gateway menu switches this window, and opens or shows the others', () => {
  const asked = [];
  const item = buildGatewayMenuItem({
    gateways: {
      profiles: [
        { id: 'dev', name: 'macpro dev' },
        { id: 'mini', name: 'mini demo' },
        { id: 'droplet', name: 'Droplet' },
      ],
      activeProfileId: 'dev',
      openProfileIds: ['mini'],
    },
    switchTo: (id) => asked.push(`switch:${id}`),
    openWindow: (id) => asked.push(`window:${id}`),
  });
  const [change, open] = item.submenu;
  assert.deepEqual(
    change.submenu.map(({ checked, enabled }) => [checked, enabled]),
    [
      [true, false],
      [false, true],
      [false, true],
    ],
  );
  // A gateway another window has is shown there: this window must not take it over.
  change.submenu[1].click();
  change.submenu[2].click();
  open.submenu[2].click();
  assert.deepEqual(asked, ['window:mini', 'switch:droplet', 'window:droplet']);
  const keys = [...change.submenu, ...open.submenu].map(({ accelerator }) => accelerator);
  assert.equal(new Set(keys).size, 6);
  assert.equal(keys[0], 'Control+Command+1');
});

test('with one saved gateway the Gateway menu only says how to add another', () => {
  const { submenu } = buildGatewayMenuItem({
    gateways: { profiles: [{ id: 'dev' }], activeProfileId: 'dev', openProfileIds: [] },
  });
  assert.equal(submenu.length, 1);
  assert.equal(submenu[0].enabled, false);
});

test('a window opens on the free storage that is already signed in to its gateway', async () => {
  const windows = createGatewayWindows('/data');
  const create = async (slot) => ({ slot });
  await windows.add(create);
  const third = await windows.add(create, [3]);
  assert.equal(third.slot.number, 3);
  assert.equal((await windows.add(create, [3])).slot.number, 2);
  assert.equal((await windows.add(create, [3])).slot.number, 4);
  windows.remove(third);
  windows.release(third);
  assert.equal((await windows.add(create, [3])).slot.number, 3);
});

test('a closed window stops deciding the downloads of the next one on its storage', () => {
  const session = Object.assign(new EventEmitter(), { webRequest: { onHeadersReceived() {} } });
  const origin = 'http://127.0.0.1:5000';
  const guard = (page) =>
    guardSession(session, {
      origin,
      developmentUrl: () => null,
      microphone: { guard() {} },
      reportError: assert.ifError,
      getWindow: () => page && { webContents: page },
      getConnection: () => ({ url: 'ws://127.0.0.1:7777/ws' }),
      contentSecurityPolicy: () => '',
    });
  const download = (page) => {
    let allowed = true;
    const item = { getURL: () => `blob:${origin}/file`, once() {} };
    session.emit('will-download', { preventDefault: () => (allowed = false) }, item, page);
    return allowed;
  };
  const release = guard(null);
  release();
  const page = {};
  guard(page);
  assert.equal(download(page), true);
  assert.equal(download({}), false);
});
