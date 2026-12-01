import assert from 'node:assert/strict';
import test from 'node:test';

import {
  pairingAuthorityFromSelection,
  pairingCandidatePort,
  pairingCandidateRank,
  pairingTargetNeedsRemoteListen,
  resolveRefreshedPairingSelection,
} from './app-shell-pairing-model.js';

test('pairing authority requires an explicit selection', () => {
  assert.throws(
    () => pairingAuthorityFromSelection('', '', '', ''),
    /explicit Companion pairing authority/u,
  );
});

test('pairing authority validates and preserves an existing principal choice', () => {
  assert.throws(
    () => pairingAuthorityFromSelection('existing-principal', ' ', '', ''),
    /existing principal ID/u,
  );
  assert.deepEqual(pairingAuthorityFromSelection('existing-principal', ' owner-id ', '', ''), {
    kind: 'existing-principal',
    principalId: 'owner-id',
  });
});

test('pairing authority validates and preserves a new service principal choice', () => {
  assert.throws(
    () => pairingAuthorityFromSelection('new-service-principal', '', 'Companion', ''),
    /service principal role/u,
  );
  assert.deepEqual(
    pairingAuthorityFromSelection('new-service-principal', '', ' Companion phone ', 'operator'),
    {
      kind: 'new-service-principal',
      displayName: 'Companion phone',
      roles: [{ role: 'operator', scope: { kind: 'global' } }],
    },
  );
});

test('pairingCandidateRank keeps proxied wss:// first, then direct TLS wss://, then ws:// LAN and tailnet', () => {
  const candidates = [
    { gatewayUrl: 'ws://macpro.tail73dab7.ts.net:7801/ws', kind: 'tailnet' as const },
    { gatewayUrl: 'ws://192.168.1.12:7801/ws', kind: 'lan' as const },
    { gatewayUrl: 'wss://192.168.1.12:7778/ws', kind: 'lan' as const, directTls: true },
    {
      gatewayUrl: 'wss://macpro.tail73dab7.ts.net:7843/ws',
      kind: 'tailnet' as const,
      viaProxy: true,
    },
    { gatewayUrl: 'wss://farm.example.com/ws', kind: 'public' as const, viaProxy: true },
  ];
  const sorted = [...candidates].sort((a, b) => pairingCandidateRank(a) - pairingCandidateRank(b));
  assert.deepEqual(
    sorted.map((c) => c.gatewayUrl),
    [
      'wss://macpro.tail73dab7.ts.net:7843/ws',
      'wss://farm.example.com/ws',
      'wss://192.168.1.12:7778/ws',
      'ws://192.168.1.12:7801/ws',
      'ws://macpro.tail73dab7.ts.net:7801/ws',
    ],
  );
});

test('pairingTargetNeedsRemoteListen enforces remote listen for directTls while staying backwards-compatible with older proxied wss://', () => {
  assert.equal(
    pairingTargetNeedsRemoteListen({
      gatewayUrl: 'wss://macpro.tail73dab7.ts.net:7843/ws',
      kind: 'tailnet',
      viaProxy: true,
    }),
    false,
  );
  // Older gateway returning a proxied wss:// Serve candidate without viaProxy must not be blocked.
  assert.equal(
    pairingTargetNeedsRemoteListen({
      gatewayUrl: 'wss://macpro.tail73dab7.ts.net:7843/ws',
      kind: 'tailnet',
    }),
    false,
  );
  assert.equal(
    pairingTargetNeedsRemoteListen({
      gatewayUrl: 'wss://farm.example.com/ws',
      kind: 'public',
      viaProxy: true,
    }),
    false,
  );
  assert.equal(
    pairingTargetNeedsRemoteListen({
      gatewayUrl: 'wss://macpro.tail73dab7.ts.net:7778/ws',
      kind: 'tailnet',
      directTls: true,
    }),
    true,
  );
  assert.equal(
    pairingTargetNeedsRemoteListen({
      gatewayUrl: 'wss://192.168.1.12:7778/ws',
      kind: 'lan',
      directTls: true,
    }),
    true,
  );
  assert.equal(
    pairingTargetNeedsRemoteListen({
      gatewayUrl: 'ws://macpro.tail73dab7.ts.net:7801/ws',
      kind: 'tailnet',
    }),
    true,
  );
  assert.equal(
    pairingTargetNeedsRemoteListen({
      gatewayUrl: 'ws://192.168.1.12:7801/ws',
      kind: 'lan',
    }),
    true,
  );
  assert.equal(
    pairingTargetNeedsRemoteListen({
      gatewayUrl: 'wss://custom.example.com/ws',
    }),
    false,
  );
});

test('resolveRefreshedPairingSelection preserves manual edits made while async candidates were loading', () => {
  const untouched = resolveRefreshedPairingSelection({
    touched: false,
    current: { selectedTargetUrls: [], includeLanGateway: false, includeRemoteGateway: false },
    defaultTargetUrl: 'wss://macpro.tail73dab7.ts.net:7843/ws',
    lanGatewayUrl: 'ws://192.168.1.12:7801/ws',
    remoteGatewayUrl: '',
  });
  assert.deepEqual(untouched, {
    selectedTargetUrls: ['wss://macpro.tail73dab7.ts.net:7843/ws'],
    includeLanGateway: false,
    includeRemoteGateway: false,
  });

  const manual = {
    selectedTargetUrls: [],
    includeLanGateway: false,
    includeRemoteGateway: true,
  };
  const preserved = resolveRefreshedPairingSelection({
    touched: true,
    current: manual,
    defaultTargetUrl: 'wss://macpro.tail73dab7.ts.net:7843/ws',
    lanGatewayUrl: 'ws://192.168.1.12:7801/ws',
    remoteGatewayUrl: 'wss://custom.example.com/ws',
  });
  assert.deepEqual(preserved, manual);
});

test('pairingCandidatePort skips remote wss:// proxy ports while keeping ws:// and loopback wss:// ports', () => {
  assert.equal(pairingCandidatePort('wss://macpro.tail73dab7.ts.net:7843/ws'), undefined);
  assert.equal(pairingCandidatePort('wss://127.0.0.1:7778/ws'), 7778);
  assert.equal(pairingCandidatePort('ws://192.168.1.12:7801/ws'), 7801);
});
