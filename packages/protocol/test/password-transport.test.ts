import assert from 'node:assert/strict';
import test from 'node:test';

import {
  exchangeSignInSecret,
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
  ])
    assert.equal(passwordProtectedUrl(url), true, url);
  // An address shape does not prove a WireGuard tunnel.
  for (const url of [
    'ws://192.168.128.61:7777/ws',
    'ws://100.113.11.11:7777',
    'ws://macwork.tail73dab7.ts.net:7777/ws',
    'ws://[fd7a:115c:a1e0::1]:7777',
    'nonsense',
  ])
    assert.equal(passwordProtectedUrl(url), false, url);
  assert.equal(passwordProtectedHost('::ffff:127.0.0.1'), true);
});

test('passwordProtectedUrl parses loopback ws:// hosts even when URL only parses http(s) schemes (React Native)', (t) => {
  const RealURL = globalThis.URL;
  class ReactNativeLikeURL extends RealURL {
    override get hostname(): string {
      // Mirrors react-native's URL polyfill, which only populates hostname for http(s):.
      if (this.protocol !== 'http:' && this.protocol !== 'https:') return '';
      return super.hostname;
    }
  }
  Object.defineProperty(globalThis, 'URL', {
    configurable: true,
    writable: true,
    value: ReactNativeLikeURL,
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
  assert.equal(passwordProtectedUrl('ws://[::1]:7777/ws'), true);
  assert.equal(passwordProtectedUrl('wss://farm.example:7778/ws'), true);
  assert.equal(passwordProtectedUrl('ws://192.168.128.61:7777/ws'), false);
  assert.equal(passwordProtectedUrl('wss://'), false);
  assert.equal(passwordProtectedUrl('ftp://localhost:7777'), false);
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
