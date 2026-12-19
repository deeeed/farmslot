import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { Events, isRecord, Methods, OPERATOR_PINS_MAX } from '@farmslot/protocol';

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

const createdAt = '2026-12-19T08:00:00.000Z';
const slot = { kind: 'slot', slotId: 'slot-a', createdAt };
const run = { kind: 'run', runId: 'run-b', createdAt, label: 'Fix login' };
const chat = { kind: 'native', nativeSessionId: 's-1', executionNodeId: 'local', createdAt };
const ask = {
  kind: 'custom',
  id: 'custom-ship',
  label: 'Ship',
  prompt: 'Ship it.',
  contexts: ['run'],
};
const LISTS = [
  {
    get: Methods.OPERATOR_PINS_GET,
    set: Methods.OPERATOR_PINS_SET,
    updated: Events.OPERATOR_PINS_UPDATED,
    entry: slot,
    directory: 'operator-pins',
  },
  {
    get: Methods.OPERATOR_QUICK_ASKS_GET,
    set: Methods.OPERATOR_QUICK_ASKS_SET,
    updated: Events.OPERATOR_QUICK_ASKS_UPDATED,
    entry: ask,
    directory: 'operator-quick-asks',
  },
];

async function signIn(gateway: Gateway, token?: string, clientKind?: string) {
  const client = await signInClient(gateway, token, clientKind);
  return {
    ...client,
    pins: () => client.ok(Methods.OPERATOR_PINS_GET, {}),
    pin: (change: object) => client.ok(Methods.OPERATOR_PINS_SET, change),
  };
}

test('each principal reads, changes and hears about only its own pins and Quick Asks', async (t) => {
  const gateway = await startGateway(t);
  const ada = service(gateway, 'ada');
  const bob = service(gateway, 'bob', ADMIN);
  const desktop = await signIn(gateway, ada.secret);
  const phone = await signIn(gateway, ada.secret, 'companion');
  const bobDesktop = await signIn(gateway, bob.secret);
  assert.equal(desktop.connected.capabilities.operatorLists, 1);

  for (const { get, set, updated, entry } of LISTS) {
    const mine = { principalId: ada.id, principalGeneration: 0, entries: [entry] };
    assert.deepEqual(await desktop.ok(get, {}), { ...mine, entries: [] });
    assert.deepEqual(await desktop.ok(set, { entries: [entry] }), mine);
    assert.deepEqual(await phone.ok(get, {}), mine);
    // Each later reply follows any event already sent on the same socket.
    assert.deepEqual(await bobDesktop.ok(get, {}), { ...mine, principalId: bob.id, entries: [] });
    assert.deepEqual(desktop.heard(updated), [mine]);
    assert.deepEqual(phone.heard(updated), [mine]);
    assert.deepEqual(bobDesktop.heard(updated), []);

    await phone.ok(set, { entries: [entry] });
    await desktop.ok(get, {});
    assert.equal(desktop.heard(updated).length, 1, 'saving the same entry sends nothing');
    const named = await bobDesktop.call(get, { principalId: ada.id });
    assert.ok(isRecord(named.error) && named.error.code === 'INVALID_PARAMS');
  }
});

test('a reissued principal id starts clean and hears nothing of its predecessor', async (t) => {
  const gateway = await startGateway(t);
  const admin = await signIn(gateway, service(gateway, 'admin', ADMIN).secret);
  const first = service(gateway, 'ada');
  const before = await signIn(gateway, first.secret);
  for (const { set, entry } of LISTS) await before.ok(set, { entries: [entry] });
  const second = await signIn(gateway, reissue(gateway, first));

  for (const [index, { get, set, updated, entry, directory }] of LISTS.entries()) {
    const record = { principalId: first.id, principalGeneration: 1, entries: [] };
    assert.deepEqual(await second.ok(get, {}), record);
    const payload = { ...record, principalGeneration: 0, entries: [entry] };
    broadcast({ type: 'event', event: updated, payload, seq: index * 2 + 1 }, first.id, 0);
    broadcast({ type: 'event', event: updated, payload, seq: index * 2 + 2 }, first.id);
    broadcastEvent(updated, payload);
    await second.ok(set, { entries: [entry] });
    await admin.ok(get, {});
    assert.deepEqual(second.heard(updated), [{ ...record, entries: [entry] }]);
    assert.deepEqual(admin.heard(updated), []);
    assert.equal(readdirSync(join(gateway.home, directory)).length, 2);
  }
});

test('changes merge per entry, and a device copy never replaces a saved pin', async (t) => {
  const gateway = await startGateway(t);
  const tab = await signIn(gateway);
  const saved = (...entries: object[]) => ({
    principalId: 'local-admin',
    principalGeneration: 0,
    entries,
  });
  await Promise.all([slot, run, chat].map((pin) => tab.pin({ entries: [pin] })));
  assert.deepEqual(await tab.pins(), saved(slot, run, chat));

  const older = { ...run, label: 'Old label' };
  const fresh = { ...slot, slotId: 'slot-z' };
  assert.deepEqual(
    await tab.pin({ entries: [older, fresh], onlyIfUnset: true }),
    saved(slot, run, chat, fresh),
  );
  assert.deepEqual(
    await tab.pin({ remove: ['slot:slot-a'], order: ['native:local:s-1', 'run:run-b'] }),
    saved(chat, run, fresh),
  );
});

test('only valid changes to the caller’s own list are accepted', async (t) => {
  const gateway = await startGateway(t);
  const ada = service(gateway, 'ada', ADMIN);
  const tab = await signIn(gateway, ada.secret);
  const refused = [
    {},
    { entries: [] },
    { entries: [slot], principalId: ada.id },
    { entries: [slot], onlyIfUnset: 'yes' },
    { entries: [slot, slot] },
    { entries: [{ ...slot, slotId: ' ' }] },
    { entries: [{ ...slot, slotId: 'x'.repeat(300) }] },
    { entries: [{ ...slot, createdAt: 'soon' }] },
    { entries: [{ kind: 'url', url: 'https://example.com', createdAt }] },
    { entries: 'slot-a' },
    { remove: [1] },
    { order: 'slot:slot-a' },
    {
      entries: Array.from({ length: OPERATOR_PINS_MAX + 1 }, (_, i) => ({
        ...slot,
        slotId: `s${i}`,
      })),
    },
  ];
  for (const params of refused) {
    const { ok, error } = await tab.call(Methods.OPERATOR_PINS_SET, params);
    assert.equal(ok, false, JSON.stringify(params).slice(0, 200));
    assert.ok(isRecord(error) && error.code === 'INVALID_PARAMS', JSON.stringify(error));
  }
  const unknownAsk = { entries: [{ kind: 'hidden', id: 'not-a-built-in' }] };
  assert.equal((await tab.call(Methods.OPERATOR_QUICK_ASKS_SET, unknownAsk)).ok, false);
  assert.deepEqual(tab.heard(Events.OPERATOR_PINS_UPDATED), []);

  const node = gateway.runtime.writer.createPrincipal(
    { type: 'node', displayName: 'n', machine: 'n' },
    [],
  );
  const token = gateway.runtime.writer.issueCredential(node.id, 'n').secret;
  const nodeClient = await signIn(gateway, token, 'node');
  for (const { get } of LISTS) {
    const { error } = await nodeClient.call(get, {});
    assert.ok(isRecord(error) && error.code === 'AUTH_FORBIDDEN');
  }
});

test('an unreadable file is reported and never overwritten', async (t) => {
  const gateway = await startGateway(t);
  const tab = await signIn(gateway);
  await tab.pin({ entries: [slot] });
  const store = join(gateway.home, 'operator-pins');
  const [file] = readdirSync(store);
  assert.ok(file);
  writeFileSync(join(store, file), '{broken');
  for (const [method, params] of [
    [Methods.OPERATOR_PINS_GET, {}],
    [Methods.OPERATOR_PINS_SET, { entries: [run] }],
  ] as const) {
    const { error } = await tab.call(method, params);
    assert.ok(isRecord(error) && error.code === 'INVALID_STATE', JSON.stringify(error));
  }
});
