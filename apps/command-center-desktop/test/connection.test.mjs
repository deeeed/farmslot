import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createConnectionStore, validateConnection } from '../src/connection.mjs';

test('connection validation rejects credential URLs and ambiguous authentication', () => {
  assert.deepEqual(validateConnection({ url: 'wss://farm.example/ws', token: 'secret' }), {
    url: 'wss://farm.example/ws',
    token: 'secret',
    rememberMe: true,
  });
  for (const value of [
    null,
    [],
    { url: 'https://farm.example' },
    { url: 'ws://user:secret@farm.example/ws' },
    { url: 'ws://farm.example/ws?token=secret' },
    { url: 'ws://farm.example/ws#secret' },
    { url: 'ws://farm.example', token: 42 },
    { url: 'ws://farm.example', token: 'a', password: 'b' },
    { url: 'ws://farm.example', extra: true },
    { url: 'ws://farm.example', rememberMe: 'yes' },
  ]) {
    assert.throws(() => validateConnection(value));
  }
});

test('storage requires encryption, round trips credentials, and restricts the saved file', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'farmslot-connection-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const connection = { url: 'ws://127.0.0.1:7777/ws', token: 'sample-secret', rememberMe: true };
  // This unit test checks the storage boundary. Live Electron validation covers safeStorage itself.
  const encoded = Buffer.from('encrypted-test-value');
  const store = createConnectionStore(directory, {
    isEncryptionAvailable: () => true,
    encryptString: (value) => {
      assert.deepEqual(JSON.parse(value), connection);
      return encoded;
    },
    decryptString: (value) => {
      assert.deepEqual(value, encoded);
      return JSON.stringify(connection);
    },
  });
  assert.equal(await store.load(), null);
  await store.save(connection);
  assert.deepEqual(await store.load(), connection);
  const path = join(directory, 'connection.encrypted');
  assert.deepEqual(await readFile(path), encoded);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const unavailable = createConnectionStore(directory, { isEncryptionAvailable: () => false });
  await assert.rejects(unavailable.save(connection), /encryption is unavailable/);
  await assert.rejects(unavailable.load(), /encryption is unavailable/);
  await writeFile(path, 'corrupted');
  await assert.rejects(store.load());
});

test('session-only login removes saved credentials without requiring encryption', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'farmslot-session-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'connection.encrypted'), 'previous encrypted login');
  await writeFile(join(directory, 'connection.encrypted.tmp'), 'previous pending login');
  const store = createConnectionStore(directory, { isEncryptionAvailable: () => false });
  const connection = { url: 'ws://localhost:7777/ws', token: 'session-secret', rememberMe: false };
  assert.deepEqual(await store.save(connection), connection);
  assert.equal(await store.load(), null);
  await assert.rejects(readFile(join(directory, 'connection.encrypted.tmp')), { code: 'ENOENT' });
});

test('pending credentials and access tokens cannot overwrite a saved login', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'farmslot-pending-login-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createConnectionStore(directory, {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value),
    decryptString: (value) => value.toString(),
  });
  const retained = { url: 'ws://localhost/ws', token: 'retained-service', rememberMe: true };
  await store.save(retained);
  await assert.rejects(
    store.save({ ...retained, token: 'unverified-person', pending: true }),
    /Verify the pending/,
  );
  await assert.rejects(
    store.save({ ...retained, token: `fsa_${'a'.repeat(32)}_${'b'.repeat(43)}` }),
    /stay in memory/,
  );
  await assert.rejects(
    store.save({ url: 'wss://farm.example/ws', password: 'owner password', rememberMe: true }),
    /Passwords cannot be saved/,
  );
  assert.deepEqual(await store.load(), retained);
});

test('desktop connection settings route password sign-in through Command Center instead of legacy password mode', async () => {
  const settingsDir = join(dirname(fileURLToPath(import.meta.url)), '../settings');
  const html = await readFile(join(settingsDir, 'index.html'), 'utf8');
  const script = await readFile(join(settingsDir, 'settings.js'), 'utf8');
  assert.doesNotMatch(html, /value="password"/);
  assert.doesNotMatch(script, /connection\.password/);
  // Command Center sign-in ("none") must be the default option on fresh launches.
  const selectMatch = html.match(/<select id="auth-mode"[^>]*>([\s\S]*?)<\/select>/u);
  assert.ok(selectMatch, 'expected #auth-mode select');
  const optionValues = [...selectMatch[1].matchAll(/<option value="([^"]+)"/gu)].map(
    (match) => match[1],
  );
  assert.deepEqual(optionValues, ['none', 'token']);
  assert.match(selectMatch[1], /<option value="none" selected>/u);

  const runSettings = async (savedConnection) => {
    const saved = [];
    let openedUi = 0;
    const makeEl = (initial = {}) => {
      const listeners = new Map();
      return {
        value: '',
        checked: false,
        hidden: false,
        required: false,
        disabled: false,
        textContent: '',
        ...initial,
        addEventListener: (type, fn) => listeners.set(type, fn),
        querySelector: (sel) => (sel === 'button' ? submitButton : null),
        querySelectorAll: () => [],
        dispatch: (type, event = {}) => listeners.get(type)?.(event),
      };
    };
    const submitButton = makeEl();
    const elements = {
      '#connection-form': makeEl(),
      '#gateway-url': makeEl({ value: 'ws://127.0.0.1:7777/ws' }),
      '#auth-mode': makeEl({ value: optionValues[0] }),
      '#secret': makeEl({ hidden: true }),
      '#secret-label': makeEl({ hidden: true }),
      '#error': makeEl(),
      '#remember-me': makeEl({ checked: true }),
      '#cancel': makeEl({ hidden: true }),
      '#desktop-form': makeEl(),
      '#shortcut': makeEl(),
      '#shortcut-status': makeEl(),
      '#development-form': makeEl({ hidden: true }),
      '#development-enabled': makeEl(),
      '#development-url': makeEl(),
      '#development-status': makeEl(),
      '#development-recovery': makeEl({ hidden: true }),
      '#development-retry': makeEl(),
      '#development-bundled': makeEl(),
    };
    const doc = {
      title: '',
      querySelector: (selector) => elements[selector] ?? makeEl(),
    };
    const win = {
      farmslotDesktop: {
        loadConnection: async () => savedConnection,
        saveConnection: async (conn) => {
          saved.push(conn);
        },
        openUi: async () => {
          openedUi += 1;
        },
        loadPreferences: async () => ({
          profile: 'Farmslot',
          shortcut: '',
          shortcutError: '',
          supportsDevelopment: false,
          development: { enabled: false, url: 'http://127.0.0.1:5173' },
        }),
        saveShortcut: async () => {},
        saveDevelopment: async () => {},
      },
    };
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    await new AsyncFunction('window', 'document', 'location', script)(win, doc, { search: '' });
    return { elements, saved, getOpenedUi: () => openedUi };
  };

  // Fresh first launch (no saved connection): defaults to Command Center sign-in, no token needed.
  const fresh = await runSettings(null);
  assert.equal(fresh.elements['#auth-mode'].value, 'none');
  assert.equal(fresh.elements['#secret'].hidden, true);
  assert.equal(fresh.elements['#secret'].required, false);
  assert.equal(fresh.elements['#secret-label'].hidden, true);
  await fresh.elements['#connection-form'].dispatch('submit', { preventDefault: () => {} });
  assert.deepEqual(fresh.saved, [
    { url: 'ws://127.0.0.1:7777/ws', rememberMe: true, pending: true },
  ]);
  assert.equal(fresh.getOpenedUi(), 1);

  // Saved connection with a service token still selects Service token and populates the secret.
  const withToken = await runSettings({
    url: 'wss://farm.example/ws',
    token: 'fs_service_token',
    rememberMe: true,
  });
  assert.equal(withToken.elements['#auth-mode'].value, 'token');
  assert.equal(withToken.elements['#secret'].hidden, false);
  assert.equal(withToken.elements['#secret'].required, true);
  assert.equal(withToken.elements['#secret'].value, 'fs_service_token');
  assert.equal(withToken.elements['#cancel'].hidden, false);
});
