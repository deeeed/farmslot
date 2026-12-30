import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  assertTrustedSender,
  CONTENT_SECURITY_POLICY,
  contentSecurityPolicyForConnection,
  gatewayViewRoute,
  isAppPage,
  linkAction,
  shouldReloadUiForCspChange,
} from '../src/security.mjs';

const origin = 'http://127.0.0.1:49152';

test('SQLite WebAssembly is allowed without granting JavaScript eval or widening worker sources', () => {
  const directives = new Map(
    CONTENT_SECURITY_POLICY.split(';').map((value) => {
      const [name, ...sources] = value.trim().split(/\s+/);
      return [name, sources];
    }),
  );
  assert.deepEqual(directives.get('script-src'), ["'self'", "'wasm-unsafe-eval'"]);
  assert.deepEqual(directives.get('worker-src'), ["'self'", 'blob:']);
  assert.deepEqual(directives.get('default-src'), ["'self'"]);
  for (const name of ['object-src', 'base-uri', 'form-action', 'frame-ancestors'])
    assert.deepEqual(directives.get(name), ["'none'"]);
  assert.deepEqual(directives.get('frame-src'), ["'self'"]);
});

test('contentSecurityPolicyForConnection scopes frame-src strictly to self and the configured gateway origin', () => {
  const parseFrameSrc = (csp) =>
    csp
      .split(';')
      .map((entry) => entry.trim().split(/\s+/))
      .find(([name]) => name === 'frame-src')
      ?.slice(1);

  assert.deepEqual(parseFrameSrc(contentSecurityPolicyForConnection(null)), ["'self'"]);
  assert.deepEqual(
    parseFrameSrc(contentSecurityPolicyForConnection({ url: 'wss://macpro.tail.ts.net/ws' })),
    ["'self'", 'https://macpro.tail.ts.net'],
  );
  assert.deepEqual(
    parseFrameSrc(contentSecurityPolicyForConnection({ url: 'ws://macpro.local:7801/ws' })),
    ["'self'", 'http://macpro.local:7801'],
  );
  assert.deepEqual(
    parseFrameSrc(contentSecurityPolicyForConnection({ url: 'https://user:pass@evil.example/ws' })),
    ["'self'"],
  );
  assert.deepEqual(
    parseFrameSrc(contentSecurityPolicyForConnection({ url: 'javascript:alert(1)' })),
    ["'self'"],
  );
  assert.deepEqual(
    parseFrameSrc(contentSecurityPolicyForConnection({ url: 'https://a;sandbox/ws' })),
    ["'self'"],
  );
  assert.deepEqual(parseFrameSrc(contentSecurityPolicyForConnection({ url: "https://a'b/ws" })), [
    "'self'",
  ]);
  assert.deepEqual(
    parseFrameSrc(contentSecurityPolicyForConnection({ url: 'ws://[::1]:7801/ws' })),
    ["'self'", 'http://[::1]:7801'],
  );
});

test('shouldReloadUiForCspChange reloads only settled UI pages whose effective CSP changed', () => {
  const baseCsp = contentSecurityPolicyForConnection(null);
  const remoteCsp = contentSecurityPolicyForConnection({ url: 'wss://macpro.tail.ts.net/ws' });
  assert.equal(
    shouldReloadUiForCspChange({
      isPending: false,
      previousCsp: baseCsp,
      nextCsp: remoteCsp,
      isOnUiPage: true,
    }),
    true,
  );
  // Never interrupt an in-flight password/pairing sign-in exchange.
  assert.equal(
    shouldReloadUiForCspChange({
      isPending: true,
      previousCsp: baseCsp,
      nextCsp: remoteCsp,
      isOnUiPage: true,
    }),
    false,
  );
  // Settings page will load /cc/ fresh when opening UI.
  assert.equal(
    shouldReloadUiForCspChange({
      isPending: false,
      previousCsp: baseCsp,
      nextCsp: remoteCsp,
      isOnUiPage: false,
    }),
    false,
  );
  // Unchanged CSP needs no reload.
  assert.equal(
    shouldReloadUiForCspChange({
      isPending: false,
      previousCsp: remoteCsp,
      nextCsp: remoteCsp,
      isOnUiPage: true,
    }),
    false,
  );
});

test('IPC requires the app window main frame and exact app origin', () => {
  const mainFrame = { url: `${origin}/cc/#fleet` };
  const webContents = { mainFrame };
  const window = { webContents, isDestroyed: () => false };
  const event = { sender: webContents, senderFrame: mainFrame };
  assert.doesNotThrow(() => assertTrustedSender(event, window, origin));
  assert.throws(() =>
    assertTrustedSender({ ...event, senderFrame: { url: mainFrame.url } }, window, origin),
  );
  assert.throws(() => assertTrustedSender({ ...event, sender: {} }, window, origin));
  mainFrame.url = 'http://127.0.0.1:49153/cc/';
  assert.throws(() => assertTrustedSender(event, window, origin));
  mainFrame.url = `${origin}/cc/assets/untrusted.html`;
  assert.throws(() => assertTrustedSender(event, window, origin));
  assert.equal(isAppPage(`${origin}/settings`, origin), true);
  assert.equal(isAppPage('not a url', origin), false);
});

test('only ordinary web links leave the app; gateway artifacts download inside it', () => {
  const connection = { url: 'wss://gateway.example/ws' };
  assert.equal(linkAction('https://example.com/path', origin, connection), 'external');
  assert.equal(
    linkAction('https://gateway.example/api/run-artifact?token=secret', origin, connection),
    'download',
  );
  assert.equal(linkAction(`blob:${origin}/example`, origin, connection), 'download');
  for (const url of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'farmslot://run',
    'https://user:pass@example.com',
    `${origin}/settings.js`,
    'blob:https://example.com/a',
  ]) {
    assert.equal(linkAction(url, origin, connection), 'deny', url);
  }
});

test('addresses of the connected gateway open their view in the app, not in a browser', () => {
  const connection = { url: 'ws://gateway.example:7777/ws' };
  const gateway = 'http://gateway.example:7777';
  for (const [url, route] of [
    [`${gateway}/#drops?drop=farm-board`, '#drops?drop=farm-board'],
    [`${gateway}/drops/farm-board`, '#drops?drop=farm-board'],
    [`${gateway}/drops/farm-board?_fs_drop=grant`, '#drops?drop=farm-board'],
    [`${gateway}/clips/farm-board`, '#drops?drop=farm-board'],
    [`${gateway}/#fleet`, '#fleet'],
    [`${gateway}/#drops?drop=farm-board&q=farm`, '#drops?drop=farm-board&q=farm'],
    [`${gateway}/#plan?tab=ideas&draft=0&draftMode=edit`, '#plan?tab=ideas'],
  ]) {
    assert.equal(gatewayViewRoute(url, connection), route, url);
    assert.equal(linkAction(url, origin, connection), 'view', url);
  }
  assert.equal(
    linkAction('https://gateway.example/drops/a', origin, { url: 'wss://gateway.example/ws' }),
    'view',
  );
  for (const url of [
    'https://github.com/deeeed/farmslot',
    'https://github.com/drops/farm-board',
    'https://github.com/#drops?drop=farm-board',
    // Another port, or another scheme, is another server.
    'http://gateway.example/drops/farm-board',
    'https://gateway.example:7777/#fleet',
    // Not a view, or one that carries more than a view.
    `${gateway}/#no-such-view`,
    `${gateway}/#drops?drop=farm-board&token=secret`,
    `${gateway}/?token=secret#fleet`,
    `${gateway}/drops/farm-board/raw`,
    `${gateway}/health`,
  ]) {
    assert.equal(gatewayViewRoute(url, connection), null, url);
    assert.equal(linkAction(url, origin, connection), 'external', url);
  }
  assert.equal(linkAction(`http://a:b@gateway.example:7777/#fleet`, origin, connection), 'deny');
  assert.equal(linkAction(`${gateway}/api/drops/a/content`, origin, connection), 'download');
  assert.equal(linkAction(`${gateway}/drops/farm-board`, origin, null), 'external');
});

test('existing notifications and clipboard permissions require the app main frame', async () => {
  const { allowsPermission } = await import('../src/security.mjs');
  const contents = {};
  const window = { webContents: contents, isDestroyed: () => false };
  const details = { isMainFrame: true, requestingUrl: `${origin}/cc/` };
  for (const permission of ['notifications', 'clipboard-read', 'clipboard-sanitized-write']) {
    assert.equal(allowsPermission(window, contents, permission, details, origin), true);
    assert.equal(
      allowsPermission(window, contents, permission, { ...details, isMainFrame: false }, origin),
      false,
    );
    assert.equal(allowsPermission(window, {}, permission, details, origin), false);
    assert.equal(
      allowsPermission(
        window,
        contents,
        permission,
        { ...details, requestingUrl: 'https://attacker.example/cc/' },
        origin,
      ),
      false,
    );
  }
});

test('the app main frame may use the microphone, and never the camera', async () => {
  const { allowsPermission } = await import('../src/security.mjs');
  const contents = {};
  const window = { webContents: contents, isDestroyed: () => false };
  const page = { isMainFrame: true, requestingUrl: `${origin}/cc/` };
  const allows = (details, from = contents) =>
    allowsPermission(window, from, 'media', { ...page, ...details }, origin);
  assert.equal(allows({ mediaTypes: ['audio'] }), true);
  assert.equal(allows({ mediaType: 'audio' }), true);
  for (const details of [
    {},
    { mediaTypes: [] },
    { mediaTypes: ['video'] },
    { mediaTypes: ['audio', 'video'] },
    { mediaType: 'video' },
    { mediaType: 'unknown' },
    { mediaTypes: ['audio'], isMainFrame: false },
    { mediaTypes: ['audio'], requestingUrl: 'https://attacker.example/cc/' },
  ])
    assert.equal(allows(details), false, JSON.stringify(details));
  assert.equal(allows({ mediaTypes: ['audio'] }, {}), false);
});

test('preload navigation changes only a Command Center fragment', async () => {
  const { readFileSync } = await import('node:fs');
  const { runInNewContext } = await import('node:vm');
  const listeners = new Map();
  const location = { pathname: '/cc/', hash: '#fleet' };
  runInNewContext(readFileSync(new URL('../src/preload.cjs', import.meta.url), 'utf8'), {
    location,
    require: (name) => {
      assert.equal(name, 'electron');
      return {
        contextBridge: { exposeInMainWorld() {} },
        ipcRenderer: { on: (channel, callback) => listeners.set(channel, callback) },
      };
    },
  });
  const navigate = listeners.get('desktop:navigate');
  navigate({}, '#runs?run=example');
  assert.equal(location.hash, '#runs?run=example');
  navigate({}, 'https://another.example');
  assert.equal(location.hash, '#runs?run=example');
  location.pathname = '/settings';
  navigate({}, '#slot/runner-1');
  assert.equal(location.hash, '#runs?run=example');
});
