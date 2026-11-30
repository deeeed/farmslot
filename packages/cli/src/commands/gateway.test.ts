import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { isGatewayHomeActivated, redactProfile } from './gateway.js';

test('redactProfile never exposes the secret in any output shape', () => {
  const entry = redactProfile(
    'lab',
    { url: 'wss://lab:7777', authMode: 'token', secret: 'topsecret' },
    'lab',
  );
  assert.deepEqual(entry, {
    name: 'lab',
    url: 'wss://lab:7777',
    active: true,
    authMode: 'token',
    loggedIn: true,
  });
  assert.ok(!JSON.stringify(entry).includes('topsecret'));
});

test('isGatewayHomeActivated inspects the target FARMSLOT_HOME rather than default ~/.farmslot', (t) => {
  const activatedHome = mkdtempSync(path.join(tmpdir(), 'farmslot-gw-activated-'));
  const unactivatedHome = mkdtempSync(path.join(tmpdir(), 'farmslot-gw-empty-'));
  t.after(() => {
    rmSync(activatedHome, { recursive: true, force: true });
    rmSync(unactivatedHome, { recursive: true, force: true });
  });
  writeFileSync(
    path.join(activatedHome, 'credentials.json'),
    JSON.stringify({
      schemaVersion: 2,
      activatedAt: '2026-08-08T03:02:51.230Z',
      principals: [],
      credentials: [],
      personSessions: [],
      personAccessTokens: [],
    }),
  );
  assert.equal(isGatewayHomeActivated(activatedHome), true);
  assert.equal(isGatewayHomeActivated(unactivatedHome), false);
});
