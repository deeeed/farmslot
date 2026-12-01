import assert from 'node:assert/strict';
import test from 'node:test';

import {
  pairingAuthorityFromSelection,
  pairingCandidatePort,
  pairingCandidateRank,
  pairingTargetNeedsRemoteListen,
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

test('pairingCandidateRank keeps secure wss:// candidates ahead of ws:// LAN and tailnet', () => {
  const candidates = [
    { gatewayUrl: 'ws://macpro.tail73dab7.ts.net:7801/ws', kind: 'tailnet' as const },
    { gatewayUrl: 'ws://192.168.1.12:7801/ws', kind: 'lan' as const },
    { gatewayUrl: 'wss://macpro.tail73dab7.ts.net:7843/ws', kind: 'tailnet' as const },
  ];
  const sorted = [...candidates].sort((a, b) => pairingCandidateRank(a) - pairingCandidateRank(b));
  assert.deepEqual(
    sorted.map((c) => c.gatewayUrl),
    [
      'wss://macpro.tail73dab7.ts.net:7843/ws',
      'ws://192.168.1.12:7801/ws',
      'ws://macpro.tail73dab7.ts.net:7801/ws',
    ],
  );
});

test('pairingTargetNeedsRemoteListen allows wss:// Tailscale Serve targets on loopback gateways', () => {
  assert.equal(
    pairingTargetNeedsRemoteListen({
      gatewayUrl: 'wss://macpro.tail73dab7.ts.net:7843/ws',
      kind: 'tailnet',
    }),
    false,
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
});

test('pairingCandidatePort skips remote wss:// proxy ports while keeping ws:// and loopback wss:// ports', () => {
  assert.equal(pairingCandidatePort('wss://macpro.tail73dab7.ts.net:7843/ws'), undefined);
  assert.equal(pairingCandidatePort('wss://127.0.0.1:7778/ws'), 7778);
  assert.equal(pairingCandidatePort('ws://192.168.1.12:7801/ws'), 7801);
});
