// Local observation follows the effective owner through real credential-store changes.
process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';

const home = mkdtempSync(path.join(tmpdir(), 'local-native-host-'));
process.env.FARMSLOT_HOME = home;
process.env.FARMSLOT_NATIVE_STATE_DIR = path.join(home, 'native');
process.env.GATEWAY_HOST = '0.0.0.0';
delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
delete process.env.FARMSLOT_NATIVE_OWNER_POSTURE;
delete process.env.FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS;

const { nativeObservations } = await import('../resources/native-observations.js');
const { createGatewayAuthRuntime } = await import('../security/auth.js');
const { createWebSocketServer } = await import('../server.js');
const { localObservationOwner, startLocalNativeHost, stopLocalNativeHostKeeper } =
  await import('./local-native-host.js');

test('credential changes start local observation for the new sole owner without a restart', async (t) => {
  const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: home });
  const wss = createWebSocketServer(createServer(), auth);
  t.after(() => {
    stopLocalNativeHostKeeper();
    nativeObservations.dispose();
    wss.close();
    rmSync(home, { recursive: true, force: true });
  });
  const settle = async () => {
    for (let i = 0; i < 3; i += 1) await tick();
  };
  const admin = [{ role: 'admin' as const, scope: { kind: 'global' as const } }];

  // Unactivated gateway bound on all interfaces: no default owner, so nothing is observed.
  startLocalNativeHost();
  await settle();
  assert.equal(localObservationOwner(), undefined);

  // Activation with one admin person starts observation for that person.
  auth.writer.createPrincipal({ type: 'person', displayName: 'Arthur' }, admin, 'arthur');
  await settle();
  assert.equal(localObservationOwner(), 'arthur');

  // A second person removes the default owner.
  auth.writer.createPrincipal({ type: 'person', displayName: 'Bob' }, admin, 'bob');
  await settle();
  assert.equal(localObservationOwner(), undefined);

  // Retiring the second person restores the sole owner.
  auth.writer.issueCredential('arthur', 'Surviving admin');
  auth.writer.retirePrincipals(['bob']);
  await settle();
  assert.equal(localObservationOwner(), 'arthur');
});
