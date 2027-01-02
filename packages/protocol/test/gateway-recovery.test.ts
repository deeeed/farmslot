import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import {
  GATEWAY_CONNECT_DEADLINE_MS,
  GATEWAY_HEARTBEAT_MS,
  GATEWAY_OUTAGE_NOTICE_MS,
  GATEWAY_PING_DEADLINE_MS,
  GATEWAY_STABLE_MS,
  GATEWAY_WAKE_PING_DEADLINE_MS,
  gatewayAuthenticationRefused,
  GatewayRecovery,
  gatewaySignInSubmissionRefused,
} from '../src/transport/gateway-recovery.js';
import { SocketOpenGate } from '../src/transport/socket-open-gate.js';

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const state = {
    enabled: true,
    supported: true,
    connects: 0,
    retires: 0,
    pings: 0,
    responses: [] as Array<{ latencyMs: number; completedAt: number }>,
    answer: async (): Promise<unknown> => ({ ok: true, serverTimeMs: Date.now() }),
  };
  const recovery = new GatewayRecovery({
    enabled: () => state.enabled,
    canProbe: () => state.supported,
    connect: () => {
      state.connects++;
      recovery.update('connecting');
    },
    retire: () => {
      state.retires++;
      recovery.update('disconnected');
    },
    onResponse: (latencyMs, completedAt) => state.responses.push({ latencyMs, completedAt }),
    ping: () => {
      state.pings++;
      return state.answer();
    },
  });
  t.after(() => recovery.dispose());
  return {
    state,
    recovery,
    settle: async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    },
  };
}

test('failed sockets back off to 30 seconds and a connection that lasts resets the delay', (t) => {
  const { state, recovery } = fixture(t);
  // The fourth attempt is still inside the unmentioned five seconds, so it does not wait longer.
  for (const delay of [500, 1000, 2000, 2000, 8000, 16000, 30000, 30000]) {
    recovery.update('disconnected');
    const before = state.connects;
    t.mock.timers.tick(delay - 1);
    assert.equal(state.connects, before);
    t.mock.timers.tick(1);
    assert.equal(state.connects, before + 1);
  }
  recovery.update('connected');
  t.mock.timers.tick(GATEWAY_STABLE_MS);
  recovery.update('disconnected');
  t.mock.timers.tick(1000);
  assert.equal(state.connects, 9);
});

test('a gateway that signs the client in and drops it again keeps the delay growing', (t) => {
  const { state, recovery } = fixture(t);
  for (const delay of [500, 1000, 2000, 4000]) {
    recovery.update('connected');
    t.mock.timers.tick(GATEWAY_STABLE_MS - 1);
    const before = state.connects;
    recovery.update('disconnected');
    t.mock.timers.tick(delay - 1);
    assert.equal(state.connects, before);
    t.mock.timers.tick(1);
    assert.equal(state.connects, before + 1);
  }
});

test('a three-second drop right after another one ends before it is mentioned', (t) => {
  const { recovery, state } = fixture(t);
  const changes: boolean[] = [];
  recovery.outage.subscribe(() => changes.push(recovery.outage.isShown()));
  // A one-second drop: the first attempt fails, the second gets through.
  recovery.update('connected');
  recovery.update('disconnected');
  t.mock.timers.tick(500);
  recovery.update('disconnected');
  t.mock.timers.tick(1000);
  recovery.update('connected');

  t.mock.timers.tick(GATEWAY_STABLE_MS - 1);
  recovery.update('disconnected');
  t.mock.timers.tick(2000);
  recovery.update('disconnected');
  const before = state.connects;
  t.mock.timers.tick(2000);
  assert.equal(state.connects, before + 1, 'retried while the drop is still unmentioned');
  recovery.update('connected');
  assert.deepEqual(changes, []);
});

test('an outage is mentioned once, after five seconds, and stays through every retry', (t) => {
  const { recovery } = fixture(t);
  const changes: boolean[] = [];
  recovery.outage.subscribe(() => changes.push(recovery.outage.isShown()));
  recovery.update('connected');
  recovery.update('disconnected');
  t.mock.timers.tick(GATEWAY_OUTAGE_NOTICE_MS - 1);
  assert.equal(recovery.outage.isBrief(), true);
  recovery.update('connected');
  assert.equal(recovery.outage.isBrief(), false);
  t.mock.timers.tick(GATEWAY_OUTAGE_NOTICE_MS);
  assert.deepEqual(changes, [], 'a short drop is never mentioned');

  recovery.update('disconnected');
  for (const failAfter of [500, 1000, 2000, 4000, 8000]) {
    t.mock.timers.tick(failAfter);
    recovery.update('disconnected');
  }
  assert.equal(recovery.outage.isBrief(), false, 'a mentioned outage is no longer brief');
  assert.deepEqual(changes, [true], 'attempts do not restart the clock or hide the notice');
  recovery.retry();
  recovery.update('disconnected');
  assert.deepEqual(changes, [true], 'a retry on request does not hide it either');
  recovery.update('connected');
  assert.deepEqual(changes, [true, false]);

  recovery.update('disconnected');
  recovery.reset();
  t.mock.timers.tick(GATEWAY_OUTAGE_NOTICE_MS);
  assert.deepEqual(changes, [true, false], 'stopping recovery is not an outage');
});

test('a probe waits while the link is still delivering a large reply', async (t) => {
  const { state, recovery, settle } = fixture(t);
  state.answer = () => new Promise(() => {});
  recovery.update('connected');
  t.mock.timers.tick(GATEWAY_HEARTBEAT_MS);
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(GATEWAY_PING_DEADLINE_MS - 1);
    recovery.heard();
  }
  await settle();
  assert.equal(state.retires, 0);
  t.mock.timers.tick(GATEWAY_PING_DEADLINE_MS);
  assert.equal(state.retires, 1, 'silence still ends the connection');
});

test('a link that goes silent mid-probe is retired a full deadline after its last frame', async (t) => {
  const { state, recovery, settle } = fixture(t);
  state.answer = () => new Promise(() => {});
  recovery.update('connected');
  t.mock.timers.tick(GATEWAY_HEARTBEAT_MS);
  t.mock.timers.tick(1_000);
  recovery.heard();
  t.mock.timers.tick(GATEWAY_PING_DEADLINE_MS - 1);
  await settle();
  assert.equal(state.retires, 0);
  t.mock.timers.tick(1);
  assert.equal(state.retires, 1);
});

test('an uncompleted socket/auth handshake is retired and retried', (t) => {
  const { state, recovery } = fixture(t);
  recovery.update('connecting');
  t.mock.timers.tick(GATEWAY_CONNECT_DEADLINE_MS - 1);
  assert.equal(state.retires, 0);
  t.mock.timers.tick(1);
  assert.equal(state.retires, 1);
  t.mock.timers.tick(1000);
  assert.equal(state.connects, 1);
});

test('a silent open socket is pinged and retired after the bounded unanswered probe', async (t) => {
  const { state, recovery, settle } = fixture(t);
  state.answer = () => new Promise(() => {});
  recovery.update('connected');
  t.mock.timers.tick(GATEWAY_HEARTBEAT_MS);
  assert.equal(state.pings, 1);
  recovery.wake();
  assert.equal(state.pings, 1, 'wake events join the in-flight probe');
  t.mock.timers.tick(GATEWAY_PING_DEADLINE_MS);
  await settle();
  assert.equal(state.retires, 1);
  t.mock.timers.tick(1000);
  assert.equal(state.connects, 1);
});

test('focus, visibility and network wakes bypass backoff but coalesce one connection attempt', (t) => {
  const { state, recovery } = fixture(t);
  recovery.update('disconnected');
  recovery.wake();
  recovery.wake();
  recovery.wake();
  assert.equal(state.connects, 1);
  recovery.update('disconnected');
  recovery.wake();
  assert.equal(
    state.connects,
    1,
    'an immediate failure cannot turn duplicate wake events into a spin',
  );
  t.mock.timers.tick(1000);
  recovery.wake();
  assert.equal(state.connects, 2);
});

test('wake pings a healthy socket without replacing it or replaying a command', async (t) => {
  const { state, recovery, settle } = fixture(t);
  recovery.update('connected');
  recovery.wake();
  recovery.wake();
  await settle();
  assert.equal(state.pings, 1);
  assert.equal(state.retires, 0);
  assert.equal(state.connects, 0);
  assert.equal(state.responses.length, 1, 'the shared pong updates existing health diagnostics');
});

test('a late probe from a retired profile cannot close its replacement', async (t) => {
  const { state, recovery, settle } = fixture(t);
  let reject!: (error: Error) => void;
  state.answer = () =>
    new Promise((_resolve, fail) => {
      reject = fail;
    });
  recovery.update('connected');
  recovery.wake();
  recovery.reset();
  recovery.update('connected');
  reject(new Error('Old profile failed'));
  await settle();
  assert.equal(state.retires, 0);
});

test('sign-out, credential refusal, background pause and disposal cancel every recovery path', (t) => {
  const { state, recovery } = fixture(t);
  recovery.update('disconnected');
  state.enabled = false;
  recovery.update('disconnected');
  recovery.wake();
  t.mock.timers.tick(120_000);
  assert.equal(state.connects, 0);
  state.enabled = true;
  recovery.update('connecting');
  recovery.dispose();
  t.mock.timers.tick(120_000);
  recovery.wake();
  assert.equal(state.retires, 0);
  assert.equal(state.connects, 0);
});

test('older gateways without the ping capability do not enter a reconnect loop', (t) => {
  const { state, recovery } = fixture(t);
  state.supported = false;
  recovery.update('connected');
  t.mock.timers.tick(90_000);
  assert.equal(state.pings, 0);
  assert.equal(state.retires, 0);
});

test('only an explicit authentication refusal blocks automatic recovery', () => {
  assert.equal(
    gatewayAuthenticationRefused(Object.assign(new Error('late'), { code: 'TIMEOUT' })),
    false,
  );
  assert.equal(
    gatewayAuthenticationRefused(
      Object.assign(new Error('slow down'), { code: 'AUTH_RATE_LIMITED' }),
    ),
    false,
    'temporary rate limits must allow saved-session recovery to retry with backoff',
  );
  assert.equal(gatewayAuthenticationRefused(new Error('Connection closed')), false);
  for (const code of [
    'AUTH_REQUIRED',
    'AUTH_FAILED',
    'AUTH_FORBIDDEN',
    'AUTH_PERSON_SESSION_REQUIRED',
    'AUTH_SESSION_ENDED',
    'AUTH_TRANSPORT_INSECURE',
    'PAIRING_FAILED',
    'PRINCIPAL_REQUIRED',
  ]) {
    assert.equal(gatewayAuthenticationRefused(Object.assign(new Error(code), { code })), true);
    assert.equal(gatewaySignInSubmissionRefused(Object.assign(new Error(code), { code })), true);
  }
  for (const code of ['AUTH_RATE_LIMITED', 'INVALID_PARAMS']) {
    assert.equal(gatewaySignInSubmissionRefused(Object.assign(new Error(code), { code })), true);
  }
  assert.equal(
    gatewaySignInSubmissionRefused(Object.assign(new Error('late'), { code: 'TIMEOUT' })),
    false,
  );
  assert.equal(gatewaySignInSubmissionRefused(new Error('Connection closed')), false);
});

test('wake probes tighten the dead-socket deadline to 3s and reconnect immediately after retiring', async (t) => {
  const { state, recovery, settle } = fixture(t);
  state.answer = () => new Promise(() => {});
  recovery.update('connected');
  recovery.wake();
  assert.equal(state.pings, 1);
  t.mock.timers.tick(GATEWAY_WAKE_PING_DEADLINE_MS - 1);
  await settle();
  assert.equal(state.retires, 0);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(state.retires, 1, 'wake probe retires dead socket at the tighter 3s deadline');
  t.mock.timers.tick(0);
  assert.equal(state.connects, 1, 'wake retirement reconnects immediately without backoff stall');
});

test('wake tightens an already in-flight passive heartbeat probe without sending a duplicate ping', async (t) => {
  const { state, recovery, settle } = fixture(t);
  state.answer = () => new Promise(() => {});
  recovery.update('connected');
  t.mock.timers.tick(GATEWAY_HEARTBEAT_MS);
  assert.equal(state.pings, 1);
  t.mock.timers.tick(500);
  recovery.wake();
  assert.equal(state.pings, 1, 'wake joins the in-flight probe instead of sending a second ping');
  t.mock.timers.tick(GATEWAY_WAKE_PING_DEADLINE_MS - 500 - 1);
  await settle();
  assert.equal(state.retires, 0);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(state.retires, 1, 'in-flight passive probe tightened to the 3s wake budget');
});

test('SocketOpenGate resolves waiters on open, is synchronous once open, and rejects cleanly on close', async () => {
  const gate = new SocketOpenGate();
  let opened = false;
  const waiting = gate.wait()!.then(() => {
    opened = true;
  });
  assert.equal(opened, false);
  gate.markOpen();
  await waiting;
  assert.equal(opened, true);
  assert.equal(gate.wait(), null, 'already-open gate needs no async hop');
  gate.markClosed('Closed after open');
  await assert.rejects(
    gate.wait()!,
    /Closed after open/,
    'a socket closed after opening must reject subsequent waiters',
  );

  const closedUnused = new SocketOpenGate();
  closedUnused.markClosed('Socket closed before auth waited');
  await assert.rejects(closedUnused.wait()!, /Socket closed before auth waited/);

  const closedWithWaiter = new SocketOpenGate();
  const pending = closedWithWaiter.wait()!;
  closedWithWaiter.markClosed('Aborted');
  await assert.rejects(pending, /Aborted/);
});
