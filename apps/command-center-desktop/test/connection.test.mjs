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
});
