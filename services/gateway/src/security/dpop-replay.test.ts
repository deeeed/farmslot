import assert from 'node:assert/strict';
import test from 'node:test';

import { createGatewayDpop, gatewayDpopMode, spendDpopProof } from './dpop.js';
import {
  DPOP_NONCE_LIFETIME_MS,
  DPOP_REPLAY_LIFETIME_MS,
  DpopNonces,
  DpopReplayCache,
  MAX_DPOP_REPLAY_ENTRIES,
  MAX_DPOP_REPLAY_ENTRIES_PER_KEY,
} from './dpop-replay.js';

test('a nonce works until it expires, only here, and only unchanged', () => {
  let now = 5_000;
  const nonces = new DpopNonces(() => now);
  const nonce = nonces.issue();
  assert(nonces.accepts(nonce));
  assert(nonces.accepts(nonce), 'a nonce may sign several proofs');
  assert(!new DpopNonces(() => now).accepts(nonce), 'another gateway, or this one restarted');
  const changed = `${nonce[0] === 'A' ? 'B' : 'A'}${nonce.slice(1)}`;
  for (const other of ['', 'nonce', changed, `${nonce}A`]) assert(!nonces.accepts(other), other);
  now += DPOP_NONCE_LIFETIME_MS - 1;
  assert(nonces.accepts(nonce));
  now += 1;
  assert(!nonces.accepts(nonce));
});

test('a proof is spent once, and forgotten only after its nonce is dead', () => {
  assert(DPOP_REPLAY_LIFETIME_MS > DPOP_NONCE_LIFETIME_MS);
  let now = 0;
  const cache = new DpopReplayCache(() => now);
  assert.equal(cache.spend('key-a', 'jti'), 'accepted');
  assert.equal(cache.spend('key-a', 'jti'), 'replayed');
  assert.equal(cache.spend('key-b', 'jti'), 'accepted', 'a jti belongs to its key');
  now = DPOP_REPLAY_LIFETIME_MS - 1;
  assert.equal(cache.spend('key-a', 'jti'), 'replayed');
  now += 1;
  assert.equal(cache.spend('key-a', 'jti'), 'accepted');
  assert.equal(cache.size, 1);
});

test('a full cache refuses new proofs and still remembers every old one', () => {
  let now = 0;
  const cache = new DpopReplayCache(() => now);
  const spend = (index: number) =>
    cache.spend(`key-${Math.floor(index / MAX_DPOP_REPLAY_ENTRIES_PER_KEY)}`, String(index));
  for (let index = 0; index < MAX_DPOP_REPLAY_ENTRIES_PER_KEY; index++)
    assert.equal(spend(index), 'accepted');
  assert.equal(cache.spend('key-0', 'one more'), 'full');
  for (let index = cache.size; index < MAX_DPOP_REPLAY_ENTRIES; index++)
    assert.equal(spend(index), 'accepted');
  assert.equal(cache.spend('new key', 'first'), 'full');
  assert.equal(spend(0), 'replayed', 'the oldest entry was not evicted');
  assert.equal(cache.size, MAX_DPOP_REPLAY_ENTRIES);
  now = DPOP_REPLAY_LIFETIME_MS;
  assert.equal(cache.spend('key-0', 'one more'), 'accepted');
  assert.equal(cache.size, 1);
});

test('a full cache answers AUTH_DPOP_BUSY and a used proof AUTH_DPOP_INVALID', () => {
  const dpop = createGatewayDpop({}, () => 0);
  const proof = { jkt: 'key', jti: '0', htm: 'GET', htu: 'https://farm.example/ws', nonce: '' };
  spendDpopProof(dpop, proof);
  assert.throws(() => spendDpopProof(dpop, proof), { code: 'AUTH_DPOP_INVALID' });
  for (let index = 1; index < MAX_DPOP_REPLAY_ENTRIES_PER_KEY; index++)
    spendDpopProof(dpop, { ...proof, jti: String(index) });
  assert.throws(() => spendDpopProof(dpop, { ...proof, jti: 'last' }), { code: 'AUTH_DPOP_BUSY' });
});

test('the mode is optional by default and a misspelled one stops the gateway', () => {
  assert.equal(gatewayDpopMode({}), 'optional');
  assert.equal(gatewayDpopMode({ FARMSLOT_GATEWAY_DPOP: 'required' }), 'required');
  assert.equal(gatewayDpopMode({ FARMSLOT_GATEWAY_DPOP: 'off' }), 'off');
  assert.throws(() => gatewayDpopMode({ FARMSLOT_GATEWAY_DPOP: 'require' }), /must be off/);
});
