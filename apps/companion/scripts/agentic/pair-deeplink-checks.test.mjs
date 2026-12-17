import assert from 'node:assert/strict';
import test from 'node:test';

import { assertInvitedUrl, proofGatewayUrl } from './pair-deeplink-checks.mjs';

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
