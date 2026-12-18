// ADR-080 Part B Lean V1: LV1-2 (store v1 load, v2 write, downgrade refusal,
// legacy-unattributed refusal, pool conversion) and LV1-3 (principal reissue,
// foreign redaction, ADR-081 export), over real store files.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import test from 'node:test';

import type { Principal, RuntimeCapabilityWindow } from '@farmslot/protocol';

import { RuntimeCapabilityStore } from '../store.js';

import {
  authorizeSharedDeviceMutation,
  exportSharedDeviceControlBinding,
  redactSharedDeviceWindow,
} from './authority.js';
import { acquireShared, DEVICE, sharedEntry, sharedFixture } from './fixture.test-support.js';
import { latestHandoff, openWindows } from './windows.js';

function principal(id: string, generation?: number, admin = false): Principal {
  return {
    id,
    subject: { type: 'person', displayName: id },
    roles: admin ? [{ role: 'admin', scope: { kind: 'global' } }] : [],
    ...(generation === undefined ? {} : { generation }),
  };
}

async function versionOnDisk(file: string): Promise<number> {
  return (JSON.parse(await readFile(file, 'utf8')) as { version: number }).version;
}

async function readyWindow(t: test.TestContext): Promise<RuntimeCapabilityWindow> {
  const fx = await sharedFixture(t);
  const registry = fx.open();
  assert.equal((await acquireShared(registry, 'slot-a', 'run-a')).ok, true);
  return structuredClone(openWindows(await registry.snapshot())[0]!);
}

test('LV1-2: a v1 store loads and stays v1 until a v2 record exists, then writes v2', async (t) => {
  const fx = await sharedFixture(t);
  const plain = fx.open(undefined, {
    catalogForSlot: async (slotId) => ({ slotId, project: 'pack', capabilities: [] }),
  });
  await plain.recover();
  await new RuntimeCapabilityStore(fx.storePath).replace(await plain.snapshot());
  assert.equal(await versionOnDisk(fx.storePath), 1, 'no shared records: version 1 bytes');

  const registry = fx.open();
  assert.equal((await acquireShared(registry, 'slot-a', 'run-a')).ok, true);
  // Main's v1 reader accepts `version === 1` only, so this is what makes an
  // older gateway refuse the file instead of forgetting windows and handoffs.
  assert.equal(await versionOnDisk(fx.storePath), 2);
  const reloaded = await new RuntimeCapabilityStore(fx.storePath).load();
  assert.equal(reloaded.windows?.[0]?.state, 'ready');
  assert.equal(reloaded.handoffs?.[0]?.incoming?.receipt?.version, 1);
});

test('LV1-2: a newer store and a v1 file carrying v2 records are both refused', async (t) => {
  const fx = await sharedFixture(t);
  assert.equal((await acquireShared(fx.open(), 'slot-a', 'run-a')).ok, true);
  const v2 = JSON.parse(await readFile(fx.storePath, 'utf8')) as Record<string, unknown>;
  await writeFile(fx.storePath, JSON.stringify({ ...v2, version: 3 }));
  await assert.rejects(new RuntimeCapabilityStore(fx.storePath).load(), /newer gateway/);
  await writeFile(fx.storePath, JSON.stringify({ ...v2, version: 1 }));
  await assert.rejects(new RuntimeCapabilityStore(fx.storePath).load(), /version 1/);
});

test('LV1-2: legacy-unattributed refuses every non-admin principal, including one named legacy', () => {
  const target = {
    owner: { runId: 'run-a' },
    authority: { kind: 'legacy-unattributed' as const, adoptedAt: '2026-12-19T00:00:00.000Z' },
  };
  const lookup = () => 0;
  for (const id of ['legacy', 'legacy-unattributed', 'run-a', '']) {
    assert.throws(
      () =>
        authorizeSharedDeviceMutation(
          target,
          { kind: 'principal', principal: principal(id) },
          lookup,
        ),
      /authority-refused/,
      `principal '${id}' is refused by kind`,
    );
  }
  authorizeSharedDeviceMutation(
    target,
    { kind: 'principal', principal: principal('ops', 0, true) },
    lookup,
  );
  authorizeSharedDeviceMutation(target, { kind: 'run-engine', runId: 'run-a' }, lookup);
  assert.throws(
    () => authorizeSharedDeviceMutation(target, { kind: 'run-engine', runId: 'run-b' }, lookup),
    /authority-refused/,
  );
});

test('LV1-2: pool conversion fences a pre-$shared lease and preflights the next borrower', async (t) => {
  const fx = await sharedFixture(t);
  // Before conversion: the slot held its device under a slot-scoped claim.
  const before = sharedEntry();
  before.cost.resources = [{ id: 'ios-sim', access: 'exclusive', kind: 'device', scope: 'slot' }];
  const legacy = fx.open(undefined, {
    catalogForSlot: async (slotId) => ({ slotId, project: 'pack', capabilities: [before] }),
  });
  assert.equal((await acquireShared(legacy, 'slot-a', 'run-old')).ok, true);
  assert.equal(await versionOnDisk(fx.storePath), 1);

  // The pool now names the device `$shared`; the gateway restarts.
  const registry = fx.open();
  await registry.recover();
  const converted = (await registry.snapshot()).leases.find(
    (lease) => lease.owner.runId === 'run-old',
  );
  assert.equal(converted?.state, 'acquired', 'the running borrower keeps its device');
  assert.ok(converted?.claims?.some((claim) => claim.id === DEVICE.physicalId));
  assert.equal(converted?.authority?.kind, 'legacy-unattributed');
  assert.equal(await versionOnDisk(fx.storePath), 2);

  const blocked = await acquireShared(registry, 'slot-b', 'run-b');
  assert.equal(blocked.ok, false, 'another slot cannot open a window on the converted device');
  await registry.release({ slotId: 'slot-a', ownerRunId: 'run-old' });
  // First admission after conversion runs the trusted preflight with no prior
  // marker: the old borrower's install is caught before B installs anything.
  const first = await acquireShared(registry, 'slot-b', 'run-b');
  assert.equal(first.ok, false);
  assert.equal(latestHandoff(await registry.snapshot(), DEVICE.physicalId)?.state, 'quarantined');
  assert.deepEqual(
    fx.device.installs.map((install) => install.runId),
    ['run-old'],
  );
  assert.deepEqual(fx.device.exposures, []);
});

test('LV1-3: ADR-081 export is the canonical decimal of the current generation only', async (t) => {
  const window = await readyWindow(t);
  assert.deepEqual(window.authority, {
    kind: 'principal',
    principalId: 'principal-run-a',
    principalGeneration: 1,
  });
  const binding = exportSharedDeviceControlBinding(window, () => 1);
  assert.deepEqual(binding, {
    slotId: 'slot-a',
    slotEpoch: 1,
    windowId: window.id,
    state: 'ready',
    physicalId: DEVICE.physicalId,
    principalId: 'principal-run-a',
    principalGeneration: '1',
    handoffEpoch: window.handoffEpoch,
  });
  // Reissued (generation 2) or retired: no binding, and the old holder is refused.
  assert.throws(() => exportSharedDeviceControlBinding(window, () => 2), /reissued or retired/);
  assert.throws(() => exportSharedDeviceControlBinding(window, () => null), /reissued or retired/);
  assert.throws(
    () =>
      authorizeSharedDeviceMutation(
        window,
        { kind: 'principal', principal: principal('principal-run-a', 1) },
        () => 2,
      ),
    /authority-refused/,
  );
  authorizeSharedDeviceMutation(
    window,
    { kind: 'principal', principal: principal('principal-run-a', 1) },
    () => 1,
  );
  assert.throws(
    () => exportSharedDeviceControlBinding({ ...window, state: 'installing' }, () => 1),
    /stale-epoch/,
  );
});

test('LV1-3: a foreign window is reduced to a label with no slot, owner or authority', async (t) => {
  const window = await readyWindow(t);
  assert.deepEqual(redactSharedDeviceWindow(window, new Set(['someone-else'])), {
    redacted: true,
    kind: 'run',
    label: 'another principal',
    physicalId: DEVICE.physicalId,
    state: 'ready',
  });
  assert.equal(
    'slotId' in redactSharedDeviceWindow(window, new Set(['principal-run-a'])),
    true,
    'the owner sees its own window',
  );
});
