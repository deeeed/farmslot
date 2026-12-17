import assert from 'node:assert/strict';
import test from 'node:test';

import {
  canDialImplicitGateway,
  filterConnectableGatewayUrls,
  gatewayWebSocketToHttpOrigin,
  parseHostedGatewayConnection,
  resolveGatewayConnectionSource,
  resolveGatewayWebSocketUrl,
  resolveGatewayWebSocketUrls,
} from './gateway-url.js';

test('gateway websocket URL falls back when Vite env is absent or blank', () => {
  const location = { protocol: 'http:', host: 'localhost:5174' };

  assert.equal(resolveGatewayWebSocketUrl(undefined, location), 'ws://localhost:5174/ws');
  assert.equal(resolveGatewayWebSocketUrl('', location), 'ws://localhost:5174/ws');
  assert.equal(resolveGatewayWebSocketUrl('   ', location), 'ws://localhost:5174/ws');
});

test('gateway websocket URL preserves explicit configured endpoints', () => {
  assert.equal(
    resolveGatewayWebSocketUrl(' wss://gateway.example/ws ', {
      protocol: 'https:',
      host: 'ui.example',
    }),
    'wss://gateway.example/ws',
  );
  assert.equal(
    resolveGatewayWebSocketUrl(undefined, {
      protocol: 'https:',
      host: 'ui.example',
    }),
    'wss://ui.example/ws',
  );
});

test('gateway websocket URL resolves hosted connection fragments', () => {
  const payload = Buffer.from(
    JSON.stringify({
      v: 1,
      gateways: [
        { url: 'ws://localhost:7777', label: 'Local' },
        { url: 'ws://192.168.1.10:7777/ws', label: 'LAN' },
      ],
      token: 'secret-token',
    }),
  ).toString('base64url');

  assert.deepEqual(
    resolveGatewayWebSocketUrls(undefined, {
      protocol: 'https:',
      host: 'farmslot.io',
      hash: `#doctor?connect=${payload}`,
    }),
    ['ws://localhost:7777/ws', 'ws://192.168.1.10:7777/ws'],
  );
  assert.deepEqual(parseHostedGatewayConnection(`#connect=${payload}`), {
    urls: ['ws://localhost:7777/ws', 'ws://192.168.1.10:7777/ws'],
    token: 'secret-token',
  });
});

test('gateway websocket URL can reuse stored candidates', () => {
  assert.deepEqual(
    resolveGatewayWebSocketUrls(
      undefined,
      { protocol: 'https:', host: 'farmslot.io', hash: '' },
      JSON.stringify(['wss://fallback.example/ws']),
      'wss://stored.example/ws',
    ),
    ['wss://stored.example/ws', 'wss://fallback.example/ws'],
  );

  assert.deepEqual(
    resolveGatewayWebSocketUrls(
      undefined,
      { protocol: 'https:', host: 'farmslot.io', hash: '' },
      JSON.stringify(['ws://localhost:7777', 'https://gateway.example']),
    ),
    ['ws://localhost:7777/ws', 'wss://gateway.example/ws'],
  );
});

test('dev gateway url follows the page host and keeps the gateway port', () => {
  const page = { protocol: 'http:', host: 'lan.example:5175' };

  assert.equal(
    resolveGatewayWebSocketUrl('ws://localhost:7801/ws', page, '7801'),
    'ws://lan.example:7801/ws',
  );
  assert.equal(
    resolveGatewayWebSocketUrl('ws://127.0.0.1:7801', page, '7801'),
    'ws://lan.example:7801/ws',
  );
  assert.equal(resolveGatewayWebSocketUrl(undefined, page, '7801'), 'ws://lan.example:7801/ws');
  assert.equal(
    resolveGatewayWebSocketUrl(
      'ws://localhost:7801/ws',
      { protocol: 'http:', host: 'localhost:5175' },
      '7801',
    ),
    'ws://localhost:7801/ws',
  );
  assert.equal(
    resolveGatewayWebSocketUrl('wss://gateway.example/ws', page, '7801'),
    'wss://gateway.example/ws',
  );
});

test('a same-origin http gateway page consumes its #connect= link without mixed content', () => {
  // `farmslot up` without TLS opens http://localhost:<port>#connect=..., the UI the gateway serves.
  const payload = Buffer.from(
    JSON.stringify({
      v: 1,
      gateways: [
        { url: 'ws://localhost:7777/ws', label: 'Local gateway' },
        { url: 'ws://192.168.1.10:7777/ws', label: 'mac LAN' },
      ],
      code: 'one-use-invitation',
    }),
  ).toString('base64url');
  const page = { protocol: 'http:', host: 'localhost:7777', hash: `#connect=${payload}` };
  const urls = resolveGatewayWebSocketUrls(undefined, page, null, 'ws://stale:1/ws');
  assert.deepEqual(urls, ['ws://localhost:7777/ws', 'ws://192.168.1.10:7777/ws']);
  assert.equal(resolveGatewayConnectionSource(undefined, page, null, 'ws://stale:1/ws'), 'hosted');
  assert.deepEqual(filterConnectableGatewayUrls(urls, page).blocked, []);
  assert.equal(gatewayWebSocketToHttpOrigin(urls[0]), 'http://localhost:7777');
  assert.equal(parseHostedGatewayConnection(page.hash).code, 'one-use-invitation');
  // The same ws:// candidates from the hosted HTTPS page are refused as mixed content.
  assert.deepEqual(
    filterConnectableGatewayUrls(urls, { protocol: 'https:', host: 'farmslot.io' }).connectable,
    [],
  );
});

test('gateway websocket URL ignores malformed hosted and stored candidates', () => {
  assert.deepEqual(parseHostedGatewayConnection('#doctor?connect=not-base64-json'), { urls: [] });
  assert.deepEqual(
    resolveGatewayWebSocketUrls(
      undefined,
      { protocol: 'https:', host: 'farmslot.io', hash: '#doctor?connect=not-base64-json' },
      'not-json',
    ),
    ['wss://farmslot.io/ws'],
  );
});

test('gateway connection source distinguishes explicit setup from implicit fallback', () => {
  const location = { protocol: 'https:', host: 'farmslot.io', hash: '' };

  assert.equal(resolveGatewayConnectionSource(undefined, location, null, null), 'implicit');
  assert.equal(
    resolveGatewayConnectionSource(
      undefined,
      location,
      JSON.stringify(['wss://farmslot.io/ws']),
      null,
    ),
    'implicit',
  );
  assert.equal(
    resolveGatewayConnectionSource('wss://gateway.example/ws', location, null, null),
    'configured',
  );
  assert.equal(
    resolveGatewayConnectionSource(
      undefined,
      location,
      JSON.stringify(['wss://gateway.example/ws']),
      null,
    ),
    'stored',
  );

  assert.equal(
    resolveGatewayConnectionSource(undefined, location, null, 'wss://gateway.example/ws'),
    'stored',
  );
  assert.equal(
    resolveGatewayConnectionSource(undefined, location, null, 'wss://farmslot.io/ws', 'stored'),
    'stored',
  );

  const payload = Buffer.from(JSON.stringify({ v: 1, url: 'wss://gateway.example/ws' })).toString(
    'base64url',
  );
  assert.equal(
    resolveGatewayConnectionSource(undefined, { ...location, hash: `#doctor?connect=${payload}` }),
    'hosted',
  );
});

test('a gateway-served bundle dials its own /ws; a hosted sub-path bundle does not', () => {
  // The gateway serves the production bundle at its origin root.
  assert.equal(canDialImplicitGateway('/', false), true);
  assert.equal(canDialImplicitGateway(undefined, false), true);
  // farmslot.io/cc is a static host built with FARMSLOT_CC_BASE=/cc/ and has no /ws.
  assert.equal(canDialImplicitGateway('/cc/', false), false);
  assert.equal(canDialImplicitGateway('/team/cc/', false), false);
  // The Vite dev server proxies /ws whatever base it runs under.
  assert.equal(canDialImplicitGateway('/cc/', true), true);
});
