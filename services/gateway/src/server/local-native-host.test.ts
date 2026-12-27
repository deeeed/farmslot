// Local observation follows the effective owner through real credential-store changes.
process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { NativeSessionClient } from '@farmslot/agent-runtime/native';
import {
  setup,
  stopNativeStack,
  until,
} from '@farmslot/agent-runtime/native/durability.test-support';
import {
  NativeHostObservation,
  NativeSourceUnavailable,
} from '@farmslot/agent-runtime/native/observation';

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
const { getCopilotRuntime } = await import('../copilot-runtime/controller.js');
const { localNativeHostDrainArmed, startLocalNativeHost, stopLocalNativeHostKeeper } =
  await import('./local-native-host.js');

/** Whether the real local source serves `ownerId`: only a live source answers for a profile. */
async function localSource(ownerId: string): Promise<'available' | 'unavailable'> {
  try {
    await nativeObservations.localProfileStatus(ownerId, 'absent-profile');
  } catch (error) {
    if (error instanceof NativeSourceUnavailable) return 'unavailable';
    // Only a live source answers for its profiles, sampled or not yet sampled.
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'NOT_FOUND' || error.code === 'NATIVE_PROFILES_UNAVAILABLE')
    )
      return 'available';
    throw error;
  }
  throw new Error('An absent profile unexpectedly resolved');
}

/** Real local observations whose watchers and polling are running (armed and not stopped). */
const running = new Set<NativeHostObservation>();
const created: NativeHostObservation[] = [];

async function settlesTo(
  ownerId: string,
  expected: 'available' | 'unavailable',
  runningSources: number,
): Promise<void> {
  const deadline = Date.now() + 3000;
  const observe = async () => `${await localSource(ownerId)}/${running.size}`;
  let state = await observe();
  while (state !== `${expected}/${runningSources}` && Date.now() < deadline) {
    await delay(10);
    state = await observe();
  }
  assert.equal(state, `${expected}/${runningSources}`, `local source for ${ownerId}`);
}

test('credential changes start and stop the real local source without a restart', async (t) => {
  const auth = createGatewayAuthRuntime({ FARMSLOT_HOME: home });
  const httpServer = createServer();
  const wss = createWebSocketServer(httpServer, auth);
  t.after(async () => {
    stopLocalNativeHostKeeper();
    nativeObservations.dispose();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    httpServer.close();
    rmSync(home, { recursive: true, force: true });
  });
  const admin = [{ role: 'admin' as const, scope: { kind: 'global' as const } }];
  const { start, stop } = NativeHostObservation.prototype;
  t.mock.method(
    NativeHostObservation.prototype,
    'start',
    async function (this: NativeHostObservation) {
      created.push(this);
      await start.call(this);
      running.add(this);
    },
  );
  t.mock.method(NativeHostObservation.prototype, 'stop', function (this: NativeHostObservation) {
    running.delete(this);
    stop.call(this);
  });

  // Unactivated gateway bound on all interfaces: no default owner, so no local source.
  startLocalNativeHost();
  await settlesTo('arthur', 'unavailable', 0);
  assert.equal(created.length, 0);

  // Activation with one admin person starts the source for that person.
  auth.writer.createPrincipal({ type: 'person', displayName: 'Arthur' }, admin, 'arthur');
  await settlesTo('arthur', 'available', 1);
  const first = created.at(-1);

  // A second person removes the default owner: the source stops its watchers and polling.
  auth.writer.createPrincipal({ type: 'person', displayName: 'Bob' }, admin, 'bob');
  await settlesTo('arthur', 'unavailable', 0);
  await settlesTo('bob', 'unavailable', 0);
  assert.ok(first && !running.has(first));

  // Retiring the second person restores the sole owner's source.
  auth.writer.issueCredential('arthur', 'Surviving admin');
  auth.writer.retirePrincipals(['bob']);
  await settlesTo('arthur', 'available', 1);
  assert.notEqual(created.at(-1), first, 'a fresh source starts for the restored owner');
});

test('a session busy at startup defers the refresh, then the drained host is replaced and it resumes', async (t) => {
  const fixture = setup({ manualTurns: true });
  const client = new NativeSessionClient(fixture.root);
  t.after(async () => {
    stopLocalNativeHostKeeper();
    await stopNativeStack(fixture);
  });
  t.mock.method(console, 'warn', () => undefined);
  t.mock.method(console, 'log', () => undefined);
  const adopted = t.mock.method(
    getCopilotRuntime(),
    'onNativeSessionRehydrated',
    async () => undefined,
  );
  const hostFile = path.join(fixture.root, 'host.json');
  const hostPid = () => JSON.parse(readFileSync(hostFile, 'utf8')).pid;

  await client.warm();
  const session = await client.create('owner', { runner: 'codex', cwd: fixture.cwd });
  await client.send('owner', session.id, 'turn-1', 'first');
  await until(async () => (await client.inspect('owner', session.id)).state === 'running');
  // The host a deploy leaves behind: same process, older recorded runtime.
  writeFileSync(
    hostFile,
    JSON.stringify({ ...JSON.parse(readFileSync(hostFile, 'utf8')), runtimeVersion: '0.0.0' }),
  );
  const stalePid = hostPid();

  startLocalNativeHost({ client, drainPollIntervalMs: 20 });
  await until(() => localNativeHostDrainArmed());
  await delay(100);
  assert.equal(hostPid(), stalePid, 'a busy host is left running');
  assert.equal(client.metadata().hostUpdatePending, true);
  assert.equal(adopted.mock.callCount(), 0);

  await fixture.completeTurn();
  await until(() => adopted.mock.callCount() === 1);
  assert.equal(localNativeHostDrainArmed(), false);
  assert.notEqual(hostPid(), stalePid);
  assert.equal(client.metadata().hostUpdatePending, undefined);
  const resumed = await client.inspect('owner', session.id);
  assert.equal(resumed.processStopped, false);
  assert.equal(adopted.mock.calls[0]?.arguments[0]?.id, session.id);
});

test('stopping the gateway ends the drain, also during the startup refresh', async (t) => {
  const unused = async (): Promise<never> => assert.fail('the host must not be touched');
  const client = {
    metadata: () => ({ hostUpdatePending: true }),
    liveSessions: async () => [],
    refreshStaleHost: async () => ({ refreshed: false, busy: ['chat (running)'] }),
    warm: unused,
    create: unused,
  };
  t.mock.method(console, 'warn', () => undefined);
  t.after(() => stopLocalNativeHostKeeper());

  startLocalNativeHost({ client, drainPollIntervalMs: 60_000 });
  await until(() => localNativeHostDrainArmed());
  stopLocalNativeHostKeeper();
  assert.equal(localNativeHostDrainArmed(), false);

  // A first startup still refreshing when the gateway stops and starts again stays superseded.
  let finishFirst = () => {};
  let firstRead = false;
  const first = {
    ...client,
    metadata: () => {
      firstRead = true;
      return { hostUpdatePending: true };
    },
    refreshStaleHost: () =>
      new Promise<{ refreshed: boolean; busy: string[] }>((resolve) => {
        // Even one that already retired the host starts no other after the stop.
        finishFirst = () => resolve({ refreshed: true, busy: [] });
      }),
  };
  startLocalNativeHost({ client: first });
  stopLocalNativeHostKeeper();
  startLocalNativeHost({ client, drainPollIntervalMs: 60_000 });
  finishFirst();
  await until(() => localNativeHostDrainArmed());
  await delay(20);
  assert.equal(firstRead, false);
});

test('a validation stack never refreshes or drains the host of a home it may share', async (t) => {
  let calls = 0;
  const touched = async (): Promise<never> => {
    calls++;
    throw new Error('the host must not be touched');
  };
  t.after(() => {
    delete process.env.FARMSLOT_DISABLE_ORCHESTRATION;
    stopLocalNativeHostKeeper();
  });
  process.env.FARMSLOT_DISABLE_ORCHESTRATION = '1';
  startLocalNativeHost({
    client: {
      metadata: () => ({ hostUpdatePending: true }),
      liveSessions: touched,
      refreshStaleHost: touched,
      warm: touched,
      create: touched,
    },
    drainPollIntervalMs: 10,
  });
  await delay(50);
  assert.equal(localNativeHostDrainArmed(), false);
  assert.equal(calls, 0);
});
