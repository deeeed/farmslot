import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { registerConnectionIpc } from '../src/connection-ipc.mjs';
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

/** The registered handlers over a real store; `calls` records what the window was asked to do. */
async function connectionIpc(t) {
  const files = await temporaryStore(t);
  const store = files.open();
  const handlers = new Map();
  const calls = [];
  let connection = null;
  registerConnectionIpc(
    { handle: (channel, handler) => handlers.set(channel, handler) },
    {
      store,
      assertSender: (event) => {
        if (!event.trusted) throw new Error('Untrusted desktop request.');
      },
      getConnection: () => connection,
      setConnection: (next) => {
        connection = next;
      },
      resetUi: async ({ reload }) => {
        calls.push(`reset:${reload}`);
        return reload;
      },
      refreshTray: () => calls.push('tray'),
      forgetRoute: () => calls.push('forget-route'),
      reloadForCsp: () => calls.push('csp'),
      checkUiUpdate: () => calls.push('ui-update'),
    },
  );
  const invoke = async (channel, ...values) =>
    handlers.get(`desktop:${channel}`)({ trusted: true }, ...values);
  return { files, store, handlers, calls, invoke };
}

test('switching gateways replaces the live connection and its route, with no credential of the other', async (t) => {
  const { invoke, calls } = await connectionIpc(t);
  await invoke('save-connection', { url: LOCAL, token: 'local-service' });
  const remote = await invoke('save-profile', { name: 'Remote', url: REMOTE });
  calls.length = 0;
  await invoke('switch-profile', remote);
  assert.deepEqual(calls, ['forget-route', 'reset:false', 'ui-update']);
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
  await invoke('save-connection', { url: LOCAL, personSession: personSession('d') });
  assert.deepEqual(await invoke('load-connection'), { url: REMOTE, rememberMe: true });
  const saved = await files.saved();
  assert.equal(saved.activeProfileId, remote);
  assert.deepEqual(saved.profiles.find(({ id }) => id === local).personSession, personSession('d'));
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
    invoke('save-connection', { url: LOCAL, personSession: personSession('d') }),
  ]);
  assert.equal((await invoke('load-connection')).url, REMOTE);
  const saved = await files.saved();
  assert.equal(saved.activeProfileId, remote);
  assert.deepEqual(
    saved.profiles.find(({ url }) => url === LOCAL).personSession,
    personSession('d'),
  );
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
  assert.equal(handlers.size, 7);
  for (const handler of handlers.values())
    assert.throws(() => handler({ trusted: false }), /Untrusted desktop request/);
});
