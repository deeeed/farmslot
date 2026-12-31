import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createConnections, registerConnectionIpc } from '../src/connection-ipc.mjs';
import { createConnectionStore } from '../src/connection-profiles.mjs';

const LOCAL = 'ws://127.0.0.1:7777/ws';
const REMOTE = 'wss://farm.example/ws';

/** AES-GCM over a random key: what safeStorage does, without the macOS Keychain. */
function realEncryption() {
  const key = randomBytes(32);
  return {
    isEncryptionAvailable: () => true,
    encryptString(text) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    decryptString(data) {
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      decipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

function personSession(letter) {
  return {
    refreshToken: `fsr_${letter.repeat(32)}_${'b'.repeat(43)}`,
    session: {
      id: letter.repeat(32),
      principalId: `person-${letter}`,
      principalGeneration: 0,
      deviceName: 'Desktop',
      deviceKind: 'command-center',
      createdAt: '2026-11-16T00:00:00.000Z',
      lastRefreshedAt: '2026-11-16T00:00:00.000Z',
      refreshExpiresAt: '2027-11-16T00:00:00.000Z',
      revokedAt: null,
    },
  };
}

/** The same device session after a refresh. */
const refreshed = (letter) => ({
  ...personSession(letter),
  refreshToken: `fsr_${letter.repeat(32)}_${'c'.repeat(43)}`,
});

async function temporaryStore(t) {
  const directory = await mkdtemp(join(tmpdir(), 'farmslot-profiles-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const encryption = realEncryption();
  const path = join(directory, 'connection.encrypted');
  return {
    path,
    encryption,
    open: () => createConnectionStore(directory, encryption),
    saved: async () => JSON.parse(encryption.decryptString(await readFile(path))),
  };
}

test('a connection saved by an older build becomes the active profile with its credential', async (t) => {
  for (const credential of [{ token: 'service' }, { personSession: personSession('a') }]) {
    const files = await temporaryStore(t);
    const legacy = { url: LOCAL, rememberMe: true, ...credential };
    await writeFile(files.path, files.encryption.encryptString(JSON.stringify(legacy)));
    const store = files.open();
    assert.deepEqual(await store.load(), legacy);
    assert.deepEqual(store.list(), {
      activeProfileId: 'default',
      profiles: [{ id: 'default', name: '127.0.0.1:7777', url: LOCAL, rememberMe: true }],
    });
    await store.add({ name: 'Remote', url: 'https://farm.example' });
    const saved = await files.saved();
    assert.equal(saved.activeProfileId, 'default');
    assert.deepEqual(saved.profiles[0], { id: 'default', name: '127.0.0.1:7777', ...legacy });
    assert.equal(saved.profiles[1].url, REMOTE);
    const reopened = files.open();
    assert.deepEqual(await reopened.load(), legacy);
    assert.deepEqual(reopened.list(), store.list());
  }
});

test('each profile keeps its own credential across switching, renaming, restart and removal', async (t) => {
  const files = await temporaryStore(t);
  const store = files.open();
  await store.save({ url: LOCAL, token: 'local-service' });
  const remote = await store.add({ name: ' Remote ', url: REMOTE });
  const local = store.list().activeProfileId;
  assert.deepEqual(await store.activate(remote), { url: REMOTE, rememberMe: true });
  await store.save({ url: REMOTE, personSession: personSession('c') });
  await store.rename(local, 'macpro');

  const reopened = files.open();
  assert.deepEqual((await reopened.load()).personSession, personSession('c'));
  assert.equal('token' in (await reopened.load()), false);
  assert.deepEqual(
    reopened.list().profiles.map(({ name }) => name),
    ['macpro', 'Remote'],
  );
  assert.doesNotMatch(JSON.stringify(reopened.list()), /local-service|fsr_/);
  await assert.rejects(reopened.remove(remote), /Switch to another gateway/);
  assert.equal((await reopened.activate(local)).token, 'local-service');
  await reopened.remove(remote);
  assert.doesNotMatch(JSON.stringify(await files.saved()), /fsr_|farm\.example/);
  assert.equal((await stat(files.path)).mode & 0o777, 0o600);
});

test('no profile can hold a password, an access token or an unverified sign-in', async (t) => {
  const files = await temporaryStore(t);
  const accessToken = `fsa_${'a'.repeat(32)}_${'b'.repeat(43)}`;
  const store = files.open();
  await store.save({ url: LOCAL, token: 'service' });
  const refused = [
    [{ url: REMOTE, password: 'secret' }, /Passwords cannot be saved/],
    [{ url: REMOTE, token: accessToken }, /stay in memory/],
    [{ url: REMOTE, token: 'unverified', pending: true }, /Verify the pending/],
  ];
  for (const [value, message] of refused) {
    await assert.rejects(store.save(value), message);
    await assert.rejects(store.updateInactive(value), message);
    // A file with such a value, whoever wrote it, is not loaded either.
    const profile = { id: 'x', name: 'x', ...value };
    const file = JSON.stringify({ activeProfileId: 'x', profiles: [profile] });
    const other = await temporaryStore(t);
    await writeFile(other.path, other.encryption.encryptString(file));
    await assert.rejects(other.open().load(), message);
  }
  // `add` takes a name and an address; a credential passed to it is dropped.
  await store.add({ name: 'Remote', url: REMOTE, password: 'secret', token: accessToken });
  assert.doesNotMatch(JSON.stringify(await files.saved()), /secret|fsa_/);
  assert.equal((await readFile(files.path)).includes('service'), false);
});

test('names and addresses are validated, and one gateway is saved once', async (t) => {
  const store = (await temporaryStore(t)).open();
  await store.save({ url: LOCAL });
  for (const name of ['', '   ', 'x'.repeat(81), 42, undefined])
    await assert.rejects(store.add({ name, url: REMOTE }), /gateway name/);
  await assert.rejects(store.add({ name: 'A', url: 'wss://user:pw@farm.example/ws' }));
  await assert.rejects(store.add({ name: 'A', url: 'http://127.0.0.1:7777' }), /already saved as/);
  await assert.rejects(store.activate('missing'), /no longer saved/);
  await assert.rejects(store.rename('missing', 'A'), /no longer saved/);
  assert.equal(store.list().profiles.length, 1);
});

test('a session-only gateway is never written, and the next launch does not pick another one', async (t) => {
  const files = await temporaryStore(t);
  const store = files.open();
  await store.save({ url: LOCAL, token: 'remembered' });
  await store.save({ url: REMOTE, token: 'session-only', rememberMe: false });
  assert.equal(store.list().profiles.length, 2);
  assert.doesNotMatch(JSON.stringify(await files.saved()), /session-only|farm\.example/);
  const reopened = files.open();
  assert.equal(await reopened.load(), null);
  assert.deepEqual(
    reopened.list().profiles.map(({ url }) => url),
    [LOCAL],
  );
});

test('a failed write keeps the previous profiles, and later changes still run', async (t) => {
  const files = await temporaryStore(t);
  const store = files.open();
  await store.save({ url: LOCAL, token: 'kept' });
  files.encryption.isEncryptionAvailable = () => false;
  await assert.rejects(store.add({ name: 'Remote', url: REMOTE }), /encryption is unavailable/);
  assert.equal(store.list().profiles.length, 1);
  files.encryption.isEncryptionAvailable = () => true;
  await Promise.all([
    store.add({ name: 'Remote', url: REMOTE }),
    store.add({ name: 'Other', url: 'wss://other.example/ws' }),
  ]);
  assert.equal((await files.saved()).profiles.length, 3);
});

/** What a window holds: its own connection, and in `calls` what a change asked of it. */
function windowState(number, connection = null) {
  const calls = [];
  return {
    primary: number === 1,
    slot: { number },
    calls,
    getConnection: () => connection,
    setConnection: (next) => {
      connection = next;
    },
    resetUi: async ({ reload }) => {
      calls.push(`reset:${reload}`);
      return reload;
    },
    refreshTray: () => calls.push('tray'),
    leavePage: async () => calls.push(`leave ${connection?.url}`),
    openFresh: async () => calls.push(`open ${connection.url}`),
    forgetRoute: () => calls.push('forget-route'),
    reloadForCsp: () => calls.push('csp'),
    checkUiUpdate: () => calls.push('ui-update'),
    show: async () => calls.push('show'),
    start: async () => calls.push('start'),
  };
}

/** The registered handlers over a real store and the open windows, the first one primary. */
async function connectionIpc(t) {
  const files = await temporaryStore(t);
  const store = files.open();
  const handlers = new Map();
  const windows = [windowState(1)];
  const connections = createConnections({
    store,
    windows: () => windows,
    createWindow: async (id) => {
      const free = (slot) => windows.every((window) => window.slot.number !== slot);
      const number = store.loginSlots(id).find(free) ?? [2, 3, 4].find(free);
      const window = windowState(number, store.get(id, number));
      windows.push(window);
      return window;
    },
    onProfilesChanged: () => {},
  });
  registerConnectionIpc(
    { handle: (channel, handler) => handlers.set(channel, handler) },
    connections,
    (event) => {
      if (!event.window) throw new Error('Untrusted desktop request.');
      return event.window;
    },
  );
  const from =
    (window) =>
    async (channel, ...values) =>
      handlers.get(`desktop:${channel}`)({ window }, ...values);
  return {
    files,
    store,
    handlers,
    windows,
    from,
    calls: windows[0].calls,
    invoke: from(windows[0]),
  };
}

test('switching gateways replaces the live connection and its route, with no credential of the other', async (t) => {
  const { invoke, calls } = await connectionIpc(t);
  await invoke('save-connection', { url: LOCAL, token: 'local-service' });
  const remote = await invoke('save-profile', { name: 'Remote', url: REMOTE });
  calls.length = 0;
  await invoke('switch-profile', remote);
  assert.deepEqual(calls, [
    // The page being left is gone before the window has the next gateway's credential.
    `leave ${LOCAL}`,
    'forget-route',
    'reset:false',
    `open ${REMOTE}`,
    'ui-update',
  ]);
  assert.deepEqual(await invoke('load-connection'), { url: REMOTE, rememberMe: true });
  assert.equal((await invoke('list-profiles')).activeProfileId, remote);
  await assert.rejects(invoke('delete-profile', remote), /Switch to another gateway/);
});

test('a token refresh that ends after a switch stays with its own gateway', async (t) => {
  const { invoke, store, files } = await connectionIpc(t);
  await invoke('save-connection', { url: LOCAL, personSession: personSession('a') });
  const local = store.list().activeProfileId;
  const remote = await invoke('save-profile', { name: 'Remote', url: REMOTE });
  await invoke('switch-profile', remote);
  await invoke('save-connection', { url: LOCAL, personSession: refreshed('a') });
  assert.deepEqual(await invoke('load-connection'), { url: REMOTE, rememberMe: true });
  const saved = await files.saved();
  assert.equal(saved.activeProfileId, remote);
  assert.deepEqual(saved.profiles.find(({ id }) => id === local).personSession, refreshed('a'));
  await invoke('delete-profile', local);
  await assert.rejects(
    invoke('save-connection', { url: LOCAL, personSession: personSession('a') }),
    /no longer saved/,
  );
});

test('a token refresh that arrives while a switch is being written cannot undo the switch', async (t) => {
  const { invoke, files } = await connectionIpc(t);
  await invoke('save-connection', { url: LOCAL, personSession: personSession('a') });
  const remote = await invoke('save-profile', { name: 'Remote', url: REMOTE });
  await Promise.all([
    invoke('switch-profile', remote),
    invoke('save-connection', { url: LOCAL, personSession: refreshed('a') }),
  ]);
  assert.equal((await invoke('load-connection')).url, REMOTE);
  const saved = await files.saved();
  assert.equal(saved.activeProfileId, remote);
  assert.deepEqual(saved.profiles.find(({ url }) => url === LOCAL).personSession, refreshed('a'));
});

test('connecting to another address keeps the signed-in gateway, and only a verified login is saved', async (t) => {
  const { invoke, files, calls } = await connectionIpc(t);
  await invoke('save-connection', { url: LOCAL, personSession: personSession('a') });
  await assert.rejects(
    invoke('save-connection', { url: LOCAL, token: 'other', pending: true }),
    /Sign out this device/,
  );
  calls.length = 0;
  await invoke('save-connection', { url: REMOTE, token: 'typed', pending: true });
  // The page stays loaded while the sign-in is exchanged.
  assert.deepEqual(calls, ['reset:false', 'csp']);
  assert.equal((await invoke('list-profiles')).activeProfileId, null);
  assert.equal((await files.saved()).profiles.length, 1);
  await invoke('save-connection', { url: REMOTE, token: 'typed' });
  const { activeProfileId, profiles } = await invoke('list-profiles');
  assert.equal(profiles.find(({ id }) => id === activeProfileId).url, REMOTE);
  assert.deepEqual((await files.saved()).profiles[0].personSession, personSession('a'));
});

test('every connection request refuses an untrusted sender', async (t) => {
  const { handlers } = await connectionIpc(t);
  assert.equal(handlers.size, 8);
  for (const handler of handlers.values())
    assert.throws(() => handler({ window: null }), /Untrusted desktop request/);
});

/** The first window on LOCAL, and a second one opened on REMOTE, each signed in. */
async function twoWindows(t) {
  const ipc = await connectionIpc(t);
  await ipc.invoke('save-connection', { url: LOCAL, personSession: personSession('a') });
  const local = ipc.store.list().activeProfileId;
  const remote = await ipc.invoke('save-profile', { name: 'Remote', url: REMOTE });
  await ipc.invoke('open-profile-window', remote);
  const [first, second] = ipc.windows;
  const inSecond = ipc.from(second);
  await inSecond('save-connection', { url: REMOTE, personSession: personSession('d') });
  first.calls.length = 0;
  second.calls.length = 0;
  return { ...ipc, first, second, inSecond, local, remote };
}

test('two windows keep their own gateway, credential and active profile', async (t) => {
  const { invoke, inSecond, first, second, files, local, remote } = await twoWindows(t);
  assert.deepEqual((await invoke('load-connection')).personSession, personSession('a'));
  assert.deepEqual((await inSecond('load-connection')).personSession, personSession('d'));
  const seenByFirst = await invoke('list-profiles');
  assert.equal(seenByFirst.activeProfileId, local);
  assert.deepEqual(seenByFirst.openProfileIds, [remote]);
  const seenBySecond = await inSecond('list-profiles');
  assert.equal(seenBySecond.activeProfileId, remote);
  assert.deepEqual(seenBySecond.openProfileIds, [local]);
  assert.doesNotMatch(JSON.stringify([seenByFirst, seenBySecond]), /fsr_|refreshToken/);
  // A refresh in one window rotates only its own gateway's credential.
  await inSecond('save-connection', { url: REMOTE, personSession: personSession('d') });
  assert.deepEqual(first.calls, []);
  assert.deepEqual(second.calls, ['tray', 'csp', 'ui-update']);
  // The next launch still opens the gateway of the first window.
  assert.equal((await files.saved()).activeProfileId, local);
});

test('switching the second window leaves the first one and the next launch alone', async (t) => {
  const { invoke, inSecond, first, store, files, local } = await twoWindows(t);
  const other = await store.add({ name: 'Droplet', url: 'wss://droplet.example/ws' });
  await inSecond('switch-profile', other);
  assert.equal((await inSecond('load-connection')).url, 'wss://droplet.example/ws');
  assert.equal((await invoke('load-connection')).url, LOCAL);
  assert.deepEqual(first.calls, []);
  assert.equal((await files.saved()).activeProfileId, local);
});

test('a gateway is open in one window: opening or switching to it shows that window', async (t) => {
  const { invoke, inSecond, first, second, windows, local, remote } = await twoWindows(t);
  await invoke('open-profile-window', remote);
  assert.equal(windows.length, 2);
  assert.deepEqual(second.calls, ['show']);
  await assert.rejects(inSecond('switch-profile', local), /already open in another window/);
  await assert.rejects(
    inSecond('save-connection', { url: LOCAL, token: 'typed', pending: true }),
    /already open in another window/,
  );
  assert.deepEqual(first.calls, ['show', 'show']);
  assert.equal((await inSecond('load-connection')).url, REMOTE);
  await assert.rejects(inSecond('delete-profile', local), /Switch to another gateway/);
});

test('opening one gateway twice at once creates one window', async (t) => {
  const { invoke, store, windows } = await twoWindows(t);
  const other = await store.add({ name: 'Droplet', url: 'wss://droplet.example/ws' });
  await Promise.all([invoke('open-profile-window', other), invoke('open-profile-window', other)]);
  assert.equal(windows.length, 3);
  assert.deepEqual(windows[2].calls, ['start', 'show']);
});

test('a login stays in the window storage that holds its key', async (t) => {
  const { invoke, inSecond, windows, second, store, files, local, remote } = await twoWindows(t);
  // LOCAL was signed in from the first window. The second one asks for a login of its own.
  const other = await store.add({ name: 'Droplet', url: 'wss://droplet.example/ws' });
  await invoke('switch-profile', other);
  await inSecond('switch-profile', local);
  assert.deepEqual(await inSecond('load-connection'), { url: LOCAL, rememberMe: true });
  await inSecond('save-connection', { url: LOCAL, personSession: personSession('e') });
  // Signing out there again leaves the first window's login alone, also after a restart.
  await inSecond('save-connection', { url: LOCAL, personSession: null });
  assert.deepEqual(store.get(local).personSession, personSession('a'));
  await inSecond('save-connection', { url: LOCAL, personSession: personSession('e') });
  const reopened = files.open();
  await reopened.load();
  assert.deepEqual(reopened.get(local).personSession, personSession('a'));
  assert.deepEqual(reopened.get(local, 2).personSession, personSession('e'));
  assert.deepEqual(reopened.loginSlots(local), [2]);
  // A new window for REMOTE takes slot 2, which is signed in to it, once that is free.
  windows.splice(windows.indexOf(second), 1);
  await invoke('open-profile-window', remote);
  assert.equal(windows[1].slot.number, 2);
  assert.deepEqual(windows[1].getConnection().personSession, personSession('d'));
});

test('a service token works in every window, and a login in one never replaces it', async (t) => {
  const store = (await temporaryStore(t)).open();
  await store.save({ url: LOCAL, token: 'service' });
  const id = store.list().activeProfileId;
  assert.equal(store.get(id, 2).token, 'service');
  await store.save({ url: LOCAL, personSession: personSession('d') }, { activate: false, slot: 2 });
  assert.equal(store.get(id).token, 'service');
  assert.equal('token' in store.get(id, 2), false);
});

test('a session-only login of an extra window is never written', async (t) => {
  const files = await temporaryStore(t);
  const store = files.open();
  await store.save({ url: LOCAL, token: 'service' });
  await store.save(
    { url: LOCAL, personSession: personSession('d'), rememberMe: false },
    { activate: false, slot: 2 },
  );
  assert.deepEqual(store.get(store.list().activeProfileId, 2).personSession, personSession('d'));
  assert.doesNotMatch(JSON.stringify(await files.saved()), /fsr_|windowLogins/);
});

test('a page cannot replace the credential of a gateway its window is not signed in to', async (t) => {
  const { invoke, inSecond, store, local, remote } = await twoWindows(t);
  const other = await store.add({ name: 'Droplet', url: 'wss://droplet.example/ws' });
  await store.save({ url: 'wss://droplet.example/ws', token: 'kept' }, { activate: false });
  const forged = [
    { url: 'wss://droplet.example/ws', token: 'forged' },
    { url: 'wss://droplet.example/ws', personSession: personSession('e') },
    { url: LOCAL, personSession: refreshed('a') },
    { url: LOCAL, token: 'forged' },
  ];
  for (const value of forged)
    await assert.rejects(inSecond('save-connection', value), /no longer signed in/);
  await inSecond('save-connection', { url: LOCAL, personSession: null });
  assert.equal(store.get(other).token, 'kept');
  assert.deepEqual(store.get(local).personSession, personSession('a'));
  assert.deepEqual((await invoke('load-connection')).personSession, personSession('a'));
  assert.deepEqual(store.get(remote, 2).personSession, personSession('d'));
});

test('a save still queued when its page is switched away cannot touch the next gateway', async (t) => {
  const { invoke, store, files } = await connectionIpc(t);
  await invoke('save-connection', { url: REMOTE, token: 'kept' });
  const remote = store.list().activeProfileId;
  const local = await invoke('save-profile', { name: 'Local', url: LOCAL });
  await invoke('switch-profile', local);
  const [switched, ...saves] = await Promise.allSettled([
    invoke('switch-profile', remote),
    invoke('save-connection', { url: REMOTE, token: 'forged' }),
    invoke('save-connection', { url: REMOTE, token: 'forged', pending: true }),
    invoke('save-connection', { url: REMOTE, personSession: personSession('e') }),
  ]);
  assert.equal(switched.status, 'fulfilled');
  assert.deepEqual(
    saves.map(({ status }) => status),
    ['rejected', 'rejected', 'rejected'],
  );
  assert.equal((await invoke('load-connection')).token, 'kept');
  assert.doesNotMatch(JSON.stringify(await files.saved()), /forged|fsr_/);
});

test('a session-only login in the first window keeps what another window remembers', async (t) => {
  const files = await temporaryStore(t);
  const store = files.open();
  await store.save({ url: LOCAL, personSession: personSession('d') }, { activate: false, slot: 2 });
  await store.save({ url: LOCAL, personSession: personSession('a'), rememberMe: false });
  const [{ id }] = store.list().profiles;
  assert.deepEqual(store.get(id).personSession, personSession('a'));
  assert.doesNotMatch(JSON.stringify(await files.saved()), /person-a/);
  const reopened = files.open();
  assert.equal(await reopened.load(), null);
  assert.deepEqual(reopened.get(id), { url: LOCAL, rememberMe: false });
  assert.deepEqual(reopened.get(id, 2).personSession, personSession('d'));
});
