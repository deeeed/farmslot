import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertInvitedUrl,
  proofGatewayUrl,
  selectCompanionCdpTarget,
} from './pair-deeplink-checks.mjs';

test('the proof reaches the gateway at the localhost profile a default install logs in to', () => {
  assert.equal(proofGatewayUrl(7777), 'ws://localhost:7777');
});

test('the app passes only over a URL its own invitation carried', () => {
  const minted = ['ws://192.168.1.20:7777/ws', 'ws://10.0.0.5:7777/ws'];
  assert.doesNotThrow(() => assertInvitedUrl(minted, 'ws://10.0.0.5:7777/ws'));
  // Another LAN address the gateway serves, or the same one spelled differently, is not invited.
  for (const url of ['ws://192.168.1.21:7777/ws', 'ws://192.168.1.20:7777/ws/', undefined])
    assert.throws(() => assertInvitedUrl(minted, url), /not one of the invited/u);
});

test('the proof probes only the CDP target of the Companion app under test', () => {
  const targets = [
    { id: 'node-1', type: 'node', title: 'Hermes' },
    { id: 'other-1', appId: 'net.siteed.farmslot.preview' },
    { id: 'app-1', appId: 'net.siteed.farmslot.development' },
  ];
  assert.equal(selectCompanionCdpTarget(targets, 'net.siteed.farmslot.development')?.id, 'app-1');
  assert.equal(
    selectCompanionCdpTarget(targets.slice(0, 2), 'net.siteed.farmslot.development'),
    null,
  );
  assert.equal(selectCompanionCdpTarget([], 'net.siteed.farmslot.development'), null);
});
