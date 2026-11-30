import assert from 'node:assert/strict';
import test from 'node:test';

import {
  exchangeSignInSecret,
  parsePasswordTransportUrl,
  passwordProtectedHost,
  passwordProtectedUrl,
  readSignInSecret,
} from '../src/index.js';

test('a password may travel only over TLS or to this machine', () => {
  for (const url of [
    'wss://192.168.128.61:7778/ws',
    'wss://100.113.11.11:7778/ws',
    'ws://localhost:7777/ws',
    'ws://127.0.0.1:7777',
    'ws://[::1]:7777',
    'ws://[::1]/',
    'ws://[0:0:0:0:0:0:0:1]:7800/ws',
    'ws://[::ffff:127.0.0.1]:7800/ws',
  ])
    assert.equal(passwordProtectedUrl(url), true, url);
  // An address shape does not prove a WireGuard tunnel, and ambiguous authorities are rejected.
  for (const url of [
    'ws://192.168.128.61:7777/ws',
    'ws://100.113.11.11:7777',
    'ws://macwork.tail73dab7.ts.net:7777/ws',
    'ws://[fd7a:115c:a1e0::1]:7777',
    'ws://localhost@evil.com/',
    'ws://user:pass@localhost:7777/ws',
    'ws://localhost\\evil.com',
    'ws://localhost\\@evil.com/ws',
    'ws://localhost#@evil.com',
    'ws://127.0.0.1.evil.com:7777/ws',
    'ws://localhost.evil.com:7777/ws',
    'ws://127.0.0.999:7777',
    'ws://0177.0.0.1:7777',
    'ws://2130706433:7777',
    'ws://localhost:99999/ws',
    'ws://localhost:0/ws',
    'ws://[::1]evil.com',
    'ws://localhost\r\n/ws',
    'wss://user:pass@farm.example/ws',
    'wss://',
    'nonsense',
  ])
    assert.equal(passwordProtectedUrl(url), false, url);
  assert.equal(passwordProtectedHost('::ffff:127.0.0.1'), true);
  assert.equal(passwordProtectedHost('0:0:0:0:0:0:0:1'), true);
  assert.equal(passwordProtectedHost('127.0.0.999'), false);
});

test('passwordProtectedUrl does not rely on React Native global URL regex parsing and canonicalizes valid URLs', (t) => {
  const RealURL = globalThis.URL;
  class BrokenReactNativeURL {
    constructor() {
      throw new Error('passwordProtectedUrl must not call globalThis.URL');
    }
  }
  Object.defineProperty(globalThis, 'URL', {
    configurable: true,
    writable: true,
    value: BrokenReactNativeURL,
  });
  t.after(() => {
    Object.defineProperty(globalThis, 'URL', {
      configurable: true,
      writable: true,
      value: RealURL,
    });
  });

  assert.equal(passwordProtectedUrl('ws://localhost:7777/ws'), true);
  assert.equal(passwordProtectedUrl('ws://127.0.0.1:7777/ws'), true);
  assert.equal(passwordProtectedUrl('ws://[::1]:7800'), true);
  assert.equal(passwordProtectedUrl('ws://[::1]/'), true);
  assert.equal(passwordProtectedUrl('ws://[::ffff:127.0.0.1]:7800'), true);
  assert.equal(passwordProtectedUrl('wss://farm.example:7778/ws'), true);
  assert.equal(passwordProtectedUrl('ws://localhost@evil.com/'), false);
  assert.equal(passwordProtectedUrl('ws://localhost\\evil.com'), false);
  assert.equal(passwordProtectedUrl('ws://localhost#@evil.com'), false);
  assert.equal(passwordProtectedUrl('ws://192.168.128.61:7777/ws'), false);
  assert.equal(passwordProtectedUrl('wss://'), false);
  assert.equal(passwordProtectedUrl('ftp://localhost:7777'), false);

  const parsed = parsePasswordTransportUrl('WS://LOCALHOST:7800/ws?x=1');
  assert.deepEqual(parsed, {
    scheme: 'ws',
    host: 'localhost',
    port: 7800,
    protected: true,
    canonicalUrl: 'ws://localhost:7800/ws?x=1',
  });
});

test('a code-shaped secret is a pairing code only, so nothing ambiguous crosses a plain connection', async () => {
  const code = 'A'.repeat(32);
  assert.deepEqual(readSignInSecret(code, 'someone'), { code });
  const sent: unknown[] = [];
  await exchangeSignInSecret(
    readSignInSecret(code),
    async (secret) => {
      sent.push(secret);
    },
    'ws://192.168.128.61:7777/ws',
  );
  assert.deepEqual(sent, [{ code }]);
  await assert.rejects(
    exchangeSignInSecret(
      readSignInSecret('my long password'),
      async (secret) => {
        sent.push(secret);
      },
      'ws://192.168.128.61:7777/ws',
    ),
    (error: unknown) => (error as { code?: string }).code === 'AUTH_TRANSPORT_INSECURE',
  );
  assert.equal(sent.length, 1);
});
