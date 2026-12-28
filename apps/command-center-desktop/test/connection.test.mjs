import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { normalizeGatewayUrl, validateConnection } from '../src/connection.mjs';
import { createConnectionStore } from '../src/connection-profiles.mjs';

test('connection validation normalizes http(s) gateway URLs and preserves ws(s) and explicit paths', () => {
  const cases = [
    ['https://macpro.tail73dab7.ts.net:7843', 'wss://macpro.tail73dab7.ts.net:7843/ws'],
    ['https://macpro.tail73dab7.ts.net:7843/', 'wss://macpro.tail73dab7.ts.net:7843/ws'],
    ['http://127.0.0.1:7801', 'ws://127.0.0.1:7801/ws'],
    ['http://127.0.0.1:7801/', 'ws://127.0.0.1:7801/ws'],
    ['https://farm.example/ws', 'wss://farm.example/ws'],
    ['https://farm.example/ws/', 'wss://farm.example/ws/'],
    ['https://farm.example/gateway/ws/', 'wss://farm.example/gateway/ws/'],
    ['https://farm.example/custom', 'wss://farm.example/custom'],
    ['https://farm.example/custom/', 'wss://farm.example/custom/'],
    ['http://[::1]:7777', 'ws://[::1]:7777/ws'],
    ['  https://farm.example:7843  ', 'wss://farm.example:7843/ws'],
    ['ws://farm.example/ws?', 'ws://farm.example/ws'],
    ['https://farm.example/?', 'wss://farm.example/ws'],
    ['https://farm.example/#', 'wss://farm.example/ws'],
    ['wss://farm.example/ws', 'wss://farm.example/ws'],
    ['ws://127.0.0.1:7777/ws', 'ws://127.0.0.1:7777/ws'],
    ['ws://farm.example', 'ws://farm.example/'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(normalizeGatewayUrl(input), expected, input);
    assert.deepEqual(validateConnection({ url: input }), {
      url: expected,
      rememberMe: true,
    });
  }
});

test('connection validation rejects unsafe schemes, credential URLs, query params, fragments, and ambiguous authentication', () => {
  assert.deepEqual(validateConnection({ url: 'wss://farm.example/ws', token: 'secret' }), {
    url: 'wss://farm.example/ws',
    token: 'secret',
    rememberMe: true,
  });
  for (const value of [
    null,
    [],
    { url: '' },
    { url: '   ' },
    { url: 'javascript:alert(1)' },
    { url: 'file:///etc/passwd' },
    { url: 'ftp://farm.example/ws' },
    { url: 'data:text/plain,hello' },
    { url: 'ws://user:secret@farm.example/ws' },
    { url: 'https://user:secret@farm.example' },
    { url: 'http://user@127.0.0.1:7801' },
    { url: 'ws://farm.example/ws?token=secret' },
    { url: 'https://farm.example/?token=secret' },
    { url: 'ws://farm.example/ws#secret' },
    { url: 'https://farm.example/#fleet' },
    { url: 'ws://farm.example', token: 42 },
    { url: 'ws://farm.example', token: 'a', password: 'b' },
    { url: 'ws://farm.example', extra: true },
    { url: 'ws://farm.example', rememberMe: 'yes' },
  ]) {
    assert.throws(() => validateConnection(value), undefined, JSON.stringify(value));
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
      const saved = JSON.parse(value);
      assert.equal(saved.profiles.length, 1);
      assert.equal(saved.activeProfileId, saved.profiles[0].id);
      const { id, name, ...credentials } = saved.profiles[0];
      assert.deepEqual([typeof id, name], ['string', '127.0.0.1:7777']);
      assert.deepEqual(credentials, connection);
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
        listProfiles: async () => ({ activeProfileId: null, profiles: [] }),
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

async function runSettingsHarness(options = {}) {
  const {
    savedConnection = null,
    preferences = {
      profile: 'Farmslot',
      shortcut: '',
      shortcutError: '',
      supportsDevelopment: false,
      development: { enabled: false, url: 'http://localhost:5175/' },
    },
    search = '',
    onSaveConnection = null,
    onOpenUi = null,
  } = options;

  const settingsDir = join(dirname(fileURLToPath(import.meta.url)), '../settings');
  const html = await readFile(join(settingsDir, 'index.html'), 'utf8');
  const script = await readFile(join(settingsDir, 'settings.js'), 'utf8');

  const savedConnections = [];
  const savedDevelopments = [];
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
      className: '',
      ...initial,
      addEventListener: (type, fn) => listeners.set(type, fn),
      querySelector: (sel) => (sel === 'button' ? (initial.button ?? null) : null),
      querySelectorAll: () => initial.buttons ?? [],
      dispatch: (type, event = {}) => listeners.get(type)?.(event),
    };
  };

  const connectButton = makeEl({ textContent: 'Save and connect' });
  const shortcutButton = makeEl({ textContent: 'Save shortcut' });
  const devSubmitButton = makeEl({ textContent: 'Save and open' });
  const devRetryButton = makeEl({ textContent: 'Retry development UI' });
  const devBundledButton = makeEl({ textContent: 'Use bundled UI' });

  const elements = {
    '#connection-form': makeEl({ button: connectButton }),
    '#gateway-url': makeEl({ value: 'ws://127.0.0.1:7777/ws' }),
    '#auth-mode': makeEl({ value: 'none' }),
    '#secret': makeEl({ hidden: true }),
    '#secret-label': makeEl({ hidden: true }),
    '#connection-status': makeEl(),
    '#error': makeEl(),
    '#remember-me': makeEl({ checked: true }),
    '#cancel': makeEl({ hidden: true }),
    '#development-banner': makeEl({ hidden: true }),
    '#development-banner-title': makeEl(),
    '#development-banner-message': makeEl(),
    '#development-banner-bundled': makeEl(),
    '#development-banner-retry': makeEl({ hidden: true }),
    '#development-banner-status': makeEl(),
    '#desktop-form': makeEl({ button: shortcutButton }),
    '#shortcut': makeEl(),
    '#shortcut-status': makeEl(),
    '#development-form': makeEl({
      hidden: true,
      buttons: [devSubmitButton, devRetryButton, devBundledButton],
    }),
    '#development-enabled': makeEl(),
    '#development-url': makeEl(),
    '#development-status': makeEl(),
    '#development-recovery': makeEl({ hidden: true }),
    '#development-retry': devRetryButton,
    '#development-bundled': devBundledButton,
  };

  const doc = {
    title: '',
    querySelector: (selector) => elements[selector] ?? makeEl(),
  };

  const win = {
    farmslotDesktop: {
      loadConnection: async () => savedConnection,
      saveConnection: async (conn) => {
        savedConnections.push(conn);
        if (onSaveConnection) return onSaveConnection(conn);
        return validateConnection(conn);
      },
      openUi: async () => {
        openedUi += 1;
        if (onOpenUi) return onOpenUi();
      },
      loadPreferences: async () => preferences,
      saveShortcut: async () => {},
      saveDevelopment: async (dev) => {
        savedDevelopments.push(dev);
      },
    },
  };

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  await new AsyncFunction('window', 'document', 'location', script)(win, doc, { search });

  return {
    html,
    elements,
    connectButton,
    savedConnections,
    savedDevelopments,
    getOpenedUi: () => openedUi,
  };
}

test('connection settings normalize http(s) URLs, show connecting status, and re-enable submit button', async () => {
  let statusDuringOpenUi = null;
  let disabledDuringOpenUi = null;
  const harness = await runSettingsHarness({
    onOpenUi: async () => {
      statusDuringOpenUi = harness.elements['#connection-status'].textContent;
      disabledDuringOpenUi = harness.connectButton.disabled;
    },
  });

  assert.match(harness.html, /wss:\/\/ or\s+https:\/\//u);
  assert.ok(
    harness.html.indexOf('id="development-banner"') < harness.html.indexOf('id="connection-form"'),
    'expected #development-banner above #connection-form',
  );

  harness.elements['#gateway-url'].value = 'https://macpro.tail73dab7.ts.net:7843';
  await harness.elements['#connection-form'].dispatch('submit', { preventDefault: () => {} });

  assert.equal(harness.elements['#gateway-url'].value, 'wss://macpro.tail73dab7.ts.net:7843/ws');
  assert.deepEqual(harness.savedConnections, [
    { url: 'wss://macpro.tail73dab7.ts.net:7843/ws', rememberMe: true, pending: true },
  ]);
  assert.equal(statusDuringOpenUi, 'Connecting...');
  assert.equal(disabledDuringOpenUi, true);
  assert.equal(harness.connectButton.disabled, false);
  assert.equal(harness.getOpenedUi(), 1);

  // Explicit non-root path (including trailing slash) is preserved verbatim.
  harness.elements['#gateway-url'].value = 'https://farm.example/gateway/ws/';
  await harness.elements['#connection-form'].dispatch('submit', { preventDefault: () => {} });
  assert.equal(harness.elements['#gateway-url'].value, 'wss://farm.example/gateway/ws/');
  assert.equal(harness.savedConnections[1].url, 'wss://farm.example/gateway/ws/');

  // Invalid credential URL is rejected cleanly, clears connecting status, and re-enables the button.
  harness.elements['#gateway-url'].value = 'https://user:secret@macpro.tail73dab7.ts.net:7843';
  await harness.elements['#connection-form'].dispatch('submit', { preventDefault: () => {} });
  assert.equal(harness.elements['#connection-status'].textContent, '');
  assert.match(harness.elements['#error'].textContent, /without credentials/i);
  assert.equal(harness.connectButton.disabled, false);
});

test('connection settings surface top-of-page development recovery banner with 1-click bundled UI switch', async () => {
  // Hidden on production profile without developmentUnavailable.
  const prod = await runSettingsHarness();
  assert.equal(prod.elements['#development-banner'].hidden, true);

  // Hidden on dev profile when development UI is disabled and no unavailability bounce occurred.
  const devDisabled = await runSettingsHarness({
    preferences: {
      profile: 'Farmslot Dev',
      shortcut: '',
      shortcutError: '',
      supportsDevelopment: true,
      development: { enabled: false, url: 'http://localhost:5175/' },
    },
  });
  assert.equal(devDisabled.elements['#development-banner'].hidden, true);

  // Shown as info callout when dev profile has development UI enabled.
  // Without a saved connection, clicking "Use bundled UI" preserves unsaved drafts and skips openUi().
  const devEnabled = await runSettingsHarness({
    preferences: {
      profile: 'Farmslot Dev',
      shortcut: '',
      shortcutError: '',
      supportsDevelopment: true,
      development: { enabled: true, url: 'http://localhost:5175/' },
    },
  });
  assert.equal(devEnabled.elements['#development-banner'].hidden, false);
  assert.match(devEnabled.elements['#development-banner'].className, /callout-info/);
  assert.match(devEnabled.elements['#development-banner-message'].textContent, /localhost:5175/);
  assert.equal(devEnabled.elements['#development-banner-retry'].hidden, true);

  // Dirty gateway draft and invalid Vite URL draft must not be lost or break bundled recovery.
  devEnabled.elements['#gateway-url'].value = 'https://draft.example:7843';
  devEnabled.elements['#secret'].value = 'draft-token';
  devEnabled.elements['#development-url'].value = 'not-a-valid-url';

  await devEnabled.elements['#development-banner-bundled'].dispatch('click');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(devEnabled.savedDevelopments, [
    { enabled: false, url: 'http://localhost:5175/' },
  ]);
  assert.equal(devEnabled.elements['#development-enabled'].checked, false);
  assert.equal(devEnabled.elements['#development-banner'].hidden, true);
  assert.equal(devEnabled.getOpenedUi(), 0);
  assert.equal(devEnabled.elements['#gateway-url'].value, 'https://draft.example:7843');
  assert.equal(devEnabled.elements['#secret'].value, 'draft-token');
  assert.equal(
    devEnabled.elements['#connection-status'].textContent,
    'Switched to bundled UI — enter your Gateway URL and token below.',
  );

  // Once a connection is saved in-session, switching to bundled UI opens Command Center immediately.
  const savedAfterDraft = await runSettingsHarness({
    preferences: {
      profile: 'Farmslot Dev',
      shortcut: '',
      shortcutError: '',
      supportsDevelopment: true,
      development: { enabled: true, url: 'http://localhost:5175/' },
    },
  });
  savedAfterDraft.elements['#gateway-url'].value = 'https://macpro.tail73dab7.ts.net:7843';
  await savedAfterDraft.elements['#connection-form'].dispatch('submit', {
    preventDefault: () => {},
  });
  assert.equal(savedAfterDraft.getOpenedUi(), 1);
  await savedAfterDraft.elements['#development-banner-bundled'].dispatch('click');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(savedAfterDraft.getOpenedUi(), 2);

  // Shown as alert callout when bounced back with ?developmentUnavailable=1 and a saved connection.
  const unavailable = await runSettingsHarness({
    savedConnection: {
      url: 'wss://macpro.tail73dab7.ts.net:7843/ws',
      rememberMe: true,
      pending: true,
    },
    preferences: {
      profile: 'Farmslot Dev',
      shortcut: '',
      shortcutError: '',
      supportsDevelopment: true,
      development: { enabled: true, url: 'http://localhost:5175/' },
    },
    search: '?developmentUnavailable=1',
  });
  assert.equal(unavailable.elements['#development-banner'].hidden, false);
  assert.match(unavailable.elements['#development-banner'].className, /callout-alert/);
  assert.match(unavailable.elements['#development-banner-title'].textContent, /unavailable/i);
  assert.match(unavailable.elements['#development-banner-message'].textContent, /localhost:5175/);
  assert.equal(unavailable.elements['#development-banner-retry'].hidden, false);
  assert.equal(unavailable.elements['#development-recovery'].hidden, false);

  // Even if the Vite URL input below the fold has an invalid draft, 1-click bundled recovery uses the saved dev URL.
  unavailable.elements['#development-url'].value = 'ftp://invalid';
  await unavailable.elements['#development-banner-bundled'].dispatch('click');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unavailable.savedDevelopments, [
    { enabled: false, url: 'http://localhost:5175/' },
  ]);
  assert.equal(unavailable.elements['#development-enabled'].checked, false);
  assert.equal(unavailable.elements['#development-banner'].hidden, true);
  assert.equal(unavailable.elements['#development-recovery'].hidden, true);
  assert.equal(unavailable.getOpenedUi(), 1);
});

test('connection store remains readable when persisted record contains a bare trailing query', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'farmslot-legacy-query-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const legacyPayload = JSON.stringify({
    url: 'wss://farm.example/ws?',
    token: 'retained-service',
    rememberMe: true,
  });
  await writeFile(join(directory, 'connection.encrypted'), Buffer.from(legacyPayload));
  const store = createConnectionStore(directory, {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value),
    decryptString: (value) => value.toString(),
  });
  assert.deepEqual(await store.load(), {
    url: 'wss://farm.example/ws',
    token: 'retained-service',
    rememberMe: true,
  });
});
