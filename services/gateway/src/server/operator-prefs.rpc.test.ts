process.env.NODE_TEST_CONTEXT = '1';

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import WebSocket from 'ws';

import {
  DEFAULT_OPERATOR_UI_PREFERENCES,
  Events,
  type GatewayAuthConnectResult,
  isRecord,
  Methods,
  type RoleBinding,
} from '@farmslot/protocol';

await import('../runtime/mock-pty.test-support.js');
const { createGatewayAuthRuntime, initializeGatewayIdentity } = await import('../security/auth.js');
const { broadcast, broadcastEvent, createWebSocketServer } = await import('../server.js');

const ADMIN: RoleBinding[] = [{ role: 'admin', scope: { kind: 'global' } }];
const DEFAULTS = DEFAULT_OPERATOR_UI_PREFERENCES;
const STEER = { 'chat.composer.delivery': 'steer' };

/** A real gateway on its own farm home. */
async function startGateway(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'operator-prefs-'));
  const previousHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_HOME = home;
  const runtime = createGatewayAuthRuntime({ FARMSLOT_HOME: home, GATEWAY_HOST: '127.0.0.1' });
  initializeGatewayIdentity(runtime, { host: '127.0.0.1' });
  const server = createServer();
  const wss = createWebSocketServer(server, runtime);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previousHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  return {
    runtime,
    store: join(home, 'operator-preferences'),
    url: `ws://127.0.0.1:${address.port}`,
  };
}

type Gateway = Awaited<ReturnType<typeof startGateway>>;

/** A signed-in socket and every preference event it received. */
async function signIn(gateway: Gateway, token?: string, clientKind = 'ui') {
  const ws = new WebSocket(gateway.url);
  await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
  const updates: unknown[] = [];
  const pending = new Map<string, (frame: Record<string, unknown>) => void>();
  ws.on('message', (data) => {
    const frame: unknown = JSON.parse(data.toString());
    assert.ok(isRecord(frame));
    if (frame.event === Events.OPERATOR_PREFS_UPDATED) updates.push(frame.payload);
    if (typeof frame.id === 'string') pending.get(frame.id)?.(frame);
  });
  let sequence = 0;
  const call = (method: string, params: unknown) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = String(++sequence);
      pending.set(id, resolve);
      ws.send(JSON.stringify({ type: 'req', id, method, params }));
    });
  const auth = await call(Methods.AUTH_CONNECT, { clientKind, ...(token ? { token } : {}) });
  assert.equal(auth.ok, true, JSON.stringify(auth.error));
  const connected = auth.payload as GatewayAuthConnectResult;
  const ok = async (method: string, params: unknown) => {
    const frame = await call(method, params);
    assert.equal(frame.ok, true, JSON.stringify(frame.error));
    return frame.payload;
  };
  return {
    call,
    connected,
    updates,
    get: () => ok(Methods.OPERATOR_PREFS_GET, {}),
    set: (preferences: unknown, extra: object = {}) =>
      ok(Methods.OPERATOR_PREFS_SET, { preferences, ...extra }),
  };
}

function service(gateway: Gateway, name: string, roles: RoleBinding[] = []) {
  const { writer } = gateway.runtime;
  const principal = writer.createPrincipal({ type: 'service', displayName: name }, roles);
  return { id: principal.id, secret: writer.issueCredential(principal.id, name).secret };
}

test('each principal reads, changes and hears about only its own preferences', async (t) => {
  const gateway = await startGateway(t);
  const ada = service(gateway, 'ada');
  const bob = service(gateway, 'bob', ADMIN);
  const adaDesktop = await signIn(gateway, ada.secret);
  const adaPhone = await signIn(gateway, ada.secret, 'companion');
  const bobDesktop = await signIn(gateway, bob.secret);
  assert.equal(adaDesktop.connected.capabilities.operatorPrefs, 1);

  const unset = {
    principalId: ada.id,
    principalGeneration: 0,
    preferences: DEFAULTS,
    configured: [],
  };
  assert.deepEqual(await adaDesktop.get(), unset);
  const changed = {
    ...unset,
    preferences: { ...DEFAULTS, ...STEER },
    configured: ['chat.composer.delivery'],
  };
  assert.deepEqual(await adaDesktop.set(STEER), changed);
  assert.deepEqual(await adaPhone.get(), changed);
  // Each later reply follows any event already sent on the same socket.
  assert.deepEqual(await bobDesktop.get(), { ...unset, principalId: bob.id });
  assert.deepEqual(adaDesktop.updates, [changed]);
  assert.deepEqual(adaPhone.updates, [changed]);
  assert.deepEqual(bobDesktop.updates, []);

  await adaPhone.set(STEER);
  await adaDesktop.get();
  assert.equal(adaDesktop.updates.length, 1, 'saving the same value sends nothing');

  await bobDesktop.set({ 'ui.showAccountProfiles': true });
  assert.deepEqual(await adaDesktop.get(), changed);
  assert.equal(adaDesktop.updates.length, 1);
  assert.equal(bobDesktop.updates.length, 1);
});

test('a reissued principal id starts clean and hears nothing of its predecessor', async (t) => {
  const gateway = await startGateway(t);
  const admin = service(gateway, 'admin', ADMIN);
  const { writer } = gateway.runtime;
  const first = writer.createPrincipal({ type: 'service', displayName: 'ada' }, []);
  const firstKey = writer.issueCredential(first.id, 'first');
  await (await signIn(gateway, firstKey.secret)).set(STEER);

  writer.revokeCredential(firstKey.record.id);
  writer.retirePrincipals([first.id]);
  writer.createPrincipal({ type: 'service', displayName: 'ada' }, [], first.id, {
    reuseRetiredId: true,
  });
  const second = await signIn(gateway, writer.issueCredential(first.id, 'second').secret);
  const record = { principalId: first.id, principalGeneration: 1 };
  assert.deepEqual(await second.get(), { ...record, preferences: DEFAULTS, configured: [] });

  const adminDesktop = await signIn(gateway, admin.secret);
  const payload = { principalId: first.id, principalGeneration: 0, preferences: DEFAULTS };
  broadcast({ type: 'event', event: Events.OPERATOR_PREFS_UPDATED, payload, seq: 1 }, first.id, 0);
  broadcast({ type: 'event', event: Events.OPERATOR_PREFS_UPDATED, payload, seq: 2 }, first.id);
  broadcastEvent(Events.OPERATOR_PREFS_UPDATED, payload);
  await second.set({ 'chat.composer.shortcut': 'Enter' });
  await adminDesktop.get();
  assert.deepEqual(
    second.updates.map((update) => isRecord(update) && update.principalGeneration),
    [1],
  );
  assert.deepEqual(adminDesktop.updates, []);
  assert.equal(readdirSync(gateway.store).length, 2);
});

test('only the listed personal settings are accepted, for the caller alone', async (t) => {
  const gateway = await startGateway(t);
  const admin = service(gateway, 'admin', ADMIN);
  const ada = service(gateway, 'ada');
  const node = gateway.runtime.writer.createPrincipal(
    { type: 'node', displayName: 'n', machine: 'n' },
    [],
  );
  const desktop = await signIn(gateway, admin.secret);
  const refused = [
    ...[
      { approvalMode: 'bypass' },
      { safetyTier: 'yolo' },
      { defaultTransport: 'tmux' },
      { 'dispatch.sessionTransport': 'tmux' },
      { 'ui.density': 'compact' },
      { ...STEER, approvalMode: 'bypass' },
      { 'chat.composer.delivery': 'now' },
      { 'ui.showAccountProfiles': 'true' },
      {},
      [],
      'steer',
    ].map((preferences) => ({ preferences })),
    { preferences: STEER, principalId: ada.id },
    { preferences: STEER, onlyIfUnset: 'yes' },
    {},
  ];
  for (const params of refused) {
    const { ok, error } = await desktop.call(Methods.OPERATOR_PREFS_SET, params);
    assert.equal(ok, false, JSON.stringify(params));
    assert.ok(isRecord(error) && error.code === 'INVALID_PARAMS', JSON.stringify(error));
  }
  const other = await desktop.call(Methods.OPERATOR_PREFS_GET, { principalId: ada.id });
  assert.ok(isRecord(other.error) && other.error.code === 'INVALID_PARAMS');
  assert.deepEqual(desktop.updates, []);
  assert.deepEqual(await (await signIn(gateway, ada.secret)).get(), {
    principalId: ada.id,
    principalGeneration: 0,
    preferences: DEFAULTS,
    configured: [],
  });

  const token = gateway.runtime.writer.issueCredential(node.id, 'n').secret;
  const refusedNode = await (
    await signIn(gateway, token, 'node')
  ).call(Methods.OPERATOR_PREFS_GET, {});
  assert.ok(isRecord(refusedNode.error) && refusedNode.error.code === 'AUTH_FORBIDDEN');
});

test('a solo gateway keeps the local admin record and never loses a concurrent change', async (t) => {
  const gateway = await startGateway(t);
  const tab = await signIn(gateway);
  assert.equal(tab.connected.principal?.id, 'local-admin');
  await Promise.all([
    tab.set(STEER),
    tab.set({ 'ui.showAccountProfiles': true }),
    tab.set({ 'chat.composer.shortcut': 'Enter' }),
  ]);
  const saved = {
    principalId: 'local-admin',
    principalGeneration: 0,
    preferences: {
      'chat.composer.delivery': 'steer',
      'chat.composer.shortcut': 'Enter',
      'ui.showAccountProfiles': true,
    },
    configured: ['chat.composer.delivery', 'chat.composer.shortcut', 'ui.showAccountProfiles'],
  };
  assert.deepEqual(await tab.get(), saved);
  assert.deepEqual(
    await tab.set({ 'chat.composer.delivery': 'queue' }, { onlyIfUnset: true }),
    saved,
  );

  const [file] = readdirSync(gateway.store);
  assert.ok(file);
  writeFileSync(join(gateway.store, file), '{broken');
  for (const method of [Methods.OPERATOR_PREFS_GET, Methods.OPERATOR_PREFS_SET]) {
    const params = method === Methods.OPERATOR_PREFS_SET ? { preferences: STEER } : {};
    const { error } = await tab.call(method, params);
    assert.ok(isRecord(error) && error.code === 'INVALID_STATE', JSON.stringify(error));
  }
});
