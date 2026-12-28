import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  DEFAULT_OPERATOR_UI_PREFERENCES,
  Events,
  isLaunchMemory,
  isRecord,
  Methods,
  parseOperatorPrefsRecord,
} from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import {
  ADMIN,
  type Gateway,
  reissue,
  service,
  signIn as signInClient,
  startGateway,
} from './personal-rpc.test-support.js';

const { broadcast, broadcastEvent } = await import('../server.js');

const DEFAULTS = DEFAULT_OPERATOR_UI_PREFERENCES;
const STEER = { 'chat.composer.delivery': 'steer' };
const storeOf = (gateway: Gateway) => join(gateway.home, 'operator-preferences');

async function signIn(gateway: Gateway, token?: string, clientKind?: string) {
  const client = await signInClient(gateway, token, clientKind);
  return {
    ...client,
    get updates() {
      return client.heard(Events.OPERATOR_PREFS_UPDATED);
    },
    get: () => client.ok(Methods.OPERATOR_PREFS_GET, {}),
    set: (preferences: unknown, extra: object = {}) =>
      client.ok(Methods.OPERATOR_PREFS_SET, { preferences, ...extra }),
  };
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

  const launch = {
    'launch.memory': { lastNodeId: 'mini', recentFolders: [{ nodeId: 'mini', path: '/srv/app' }] },
  };
  await bobDesktop.set(launch);
  assert.deepEqual(await bobDesktop.get(), {
    ...unset,
    principalId: bob.id,
    preferences: { ...DEFAULTS, ...launch },
    configured: ['launch.memory'],
  });

  await adaPhone.set(STEER);
  await adaDesktop.get();
  assert.equal(adaDesktop.updates.length, 1, 'saving the same value sends nothing');

  await bobDesktop.set({ 'ui.showAccountProfiles': true });
  assert.deepEqual(await adaDesktop.get(), changed);
  assert.equal(adaDesktop.updates.length, 1);
  assert.equal(bobDesktop.updates.length, 2);
});

test('two devices launching at once both stay in the recent folders', async (t) => {
  const gateway = await startGateway(t);
  const desktop = await signIn(gateway);
  const phone = await signIn(gateway);
  const launch = (nodeId: string, path: string) => ({
    'launch.memory': { lastNodeId: nodeId, recentFolders: [{ nodeId, path }] },
  });
  await desktop.set(launch('mini', '/old'));
  await Promise.all([desktop.set(launch('mini', '/a')), phone.set(launch('macpro', '/b'))]);
  const record = await desktop.get();
  assert.ok(isRecord(record) && isRecord(record.preferences));
  const memory = record.preferences['launch.memory'];
  assert.ok(isLaunchMemory(memory));
  assert.deepEqual(memory.recentFolders.map((folder) => folder.path).sort(), ['/a', '/b', '/old']);
  assert.equal(memory.recentFolders[2]?.path, '/old');
  const heard = desktop.updates.length;
  await desktop.set(launch(memory.lastNodeId, memory.recentFolders[0]!.path));
  await desktop.get();
  assert.equal(desktop.updates.length, heard, 'repeating the last launch sends nothing');
});

test('a reissued principal id starts clean and hears nothing of its predecessor', async (t) => {
  const gateway = await startGateway(t);
  const admin = service(gateway, 'admin', ADMIN);
  const first = service(gateway, 'ada');
  await (await signIn(gateway, first.secret)).set(STEER);
  const second = await signIn(gateway, reissue(gateway, first));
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
  assert.equal(readdirSync(storeOf(gateway)).length, 2);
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
      { 'chat.chapters.model': 'no-provider' },
      { 'launch.memory': { lastNodeId: 'mini', recentFolders: [], token: 'x' } },
      {
        'launch.memory': {
          lastNodeId: 'mini',
          recentFolders: [{ nodeId: 'mini', path: 'relative' }],
        },
      },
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
      'chat.chapters.enabled': false,
      'chat.chapters.model': '',
      'chat.quota.autoResume': false,
      'chat.composer.delivery': 'steer',
      'chat.composer.shortcut': 'Enter',
      'ui.showAccountProfiles': true,
      'pr.mine.adopted': [],
      'ui.keyboardShortcuts': {},
      'launch.memory': { lastNodeId: '', recentFolders: [] },
      'lead.mode': { mode: 'copilot' },
    },
    configured: ['chat.composer.delivery', 'chat.composer.shortcut', 'ui.showAccountProfiles'],
  };
  assert.deepEqual(await tab.get(), saved);
  assert.deepEqual(
    await tab.set({ 'chat.composer.delivery': 'queue' }, { onlyIfUnset: true }),
    saved,
  );

  const [file] = readdirSync(storeOf(gateway));
  assert.ok(file);
  writeFileSync(join(storeOf(gateway), file), '{broken');
  for (const method of [Methods.OPERATOR_PREFS_GET, Methods.OPERATOR_PREFS_SET]) {
    const params = method === Methods.OPERATOR_PREFS_SET ? { preferences: STEER } : {};
    const { error } = await tab.call(method, params);
    assert.ok(isRecord(error) && error.code === 'INVALID_STATE', JSON.stringify(error));
  }
});

test('two devices taking PRs over at once keep both, and a full list refuses instead of dropping', async (t) => {
  const gateway = await startGateway(t);
  const desktop = await signIn(gateway);
  const phone = await signIn(gateway);
  assert.equal(desktop.connected.capabilities.prTakeovers, 1);
  const pr = (number: number) => `github.com/acme/app#${number}`;
  const change = (device: typeof desktop, takeovers: unknown) =>
    device.call(Methods.OPERATOR_PREFS_SET, { takeovers });
  const kept = async () => {
    const record = parseOperatorPrefsRecord(await desktop.get());
    assert.ok(record);
    return record.preferences['pr.mine.adopted'];
  };
  await Promise.all([change(desktop, { add: [pr(1)] }), change(phone, { add: [pr(2)] })]);
  assert.deepEqual((await kept()).sort(), [pr(1), pr(2)]);
  await Promise.all([change(desktop, { remove: [pr(1)] }), change(phone, { add: [pr(3)] })]);
  assert.deepEqual(await kept(), [pr(2), pr(3)]);

  const many = Array.from({ length: 499 }, (_, index) => pr(index + 10));
  for (const refused of [
    { takeovers: { add: many } },
    { takeovers: {} },
    { takeovers: { add: ['not a pr'] } },
    { preferences: { 'pr.mine.adopted': [] } },
  ]) {
    const { error } = await desktop.call(Methods.OPERATOR_PREFS_SET, refused);
    assert.ok(isRecord(error) && error.code === 'INVALID_PARAMS', JSON.stringify(error));
  }
  assert.deepEqual(await kept(), [pr(2), pr(3)]);
});
