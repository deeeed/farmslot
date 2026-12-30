import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

import type { RuntimeCapabilityCatalogEntry } from '@farmslot/protocol';

// Real pool files, a real capability registry and store, and `xcrun` as a real command.
const root = mkdtempSync(path.join(tmpdir(), 'farmslot-direct-device-'));
for (const dir of ['scripts', 'services/gateway', 'pool', 'projects/app', 'bin'])
  mkdirSync(path.join(root, dir), { recursive: true });
writeFileSync(path.join(root, 'CLAUDE.md'), '# Test root\n');
writeFileSync(path.join(root, 'scripts/dev.sh'), '#!/bin/sh\n');
writeFileSync(path.join(root, 'services/gateway/package.json'), '{}');
writeFileSync(
  path.join(root, 'projects/app/project.json'),
  JSON.stringify({ name: 'app', platform: 'mobile' }),
);
symlinkSync('/bin/bash', path.join(root, 'bin/bash'));
const simulators = ['OWN', 'SPARE'].map((udid) => ({ udid, name: `sim-${udid}`, state: 'Booted' }));
writeFileSync(
  path.join(root, 'bin/xcrun'),
  `#!/bin/sh\necho '${JSON.stringify({ devices: { runtime: simulators } })}'\n`,
  { mode: 0o755 },
);
process.env.FARMSLOT_ROOT = root;
process.env.FARMSLOT_POOL_DIR = path.join(root, 'pool');
process.env.FARMSLOT_PROJECTS_DIR = path.join(root, 'projects');
process.env.HOME = root;
process.env.PATH = path.join(root, 'bin');
delete process.env.ANDROID_HOME;
delete process.env.ANDROID_SDK_ROOT;

const { assertDirectDevice, directUseEnded, readDeviceReach, readMachine } =
  await import('./device-fleet-inventory.js');
const { directSlotDevice } = await import('../device-control/slot-devices.js');
const { liftDeviceFence, raiseDeviceFence } = await import('../device-control/fence.js');
const { directFenceRefusal } = await import('../device-control/direct-fence.js');
const { guardDirectCapture } = await import('../runtime/direct-capture-guard.js');
const { resourceRevisions } = await import('../resources/revisions.js');
const { assertDeviceTargetAvailable } = await import('../methods/runtime-capabilities.js');
const { registerRuntimeCapabilityRegistry } =
  await import('../runtime-capabilities/registry-handle.js');
const { RuntimeCapabilityRegistry } = await import('../runtime-capabilities/registry.js');
const { RuntimeCapabilityStore } = await import('../runtime-capabilities/store.js');
after(() => rmSync(root, { recursive: true, force: true }));

const action = (actionId: string) => ({ kind: 'slot-action' as const, actionId });
const SIMULATOR: RuntimeCapabilityCatalogEntry = {
  id: 'ios-simulator',
  project: 'app',
  label: 'Simulator',
  version: '1',
  dependencies: [],
  sharePolicy: 'exclusive',
  cost: { class: 'low', resources: [{ id: 'sim', access: 'exclusive', kind: 'device' }] },
  actions: { acquire: action('boot'), health: action('health'), release: action('stop') },
  releaseEffects: [],
  provenance: { project: 'app', providerId: 'ios-simulator', version: '1', digest: 'd' },
  availability: { state: 'available' },
};
let stopFails = false;
const registry = new RuntimeCapabilityRegistry({
  store: new RuntimeCapabilityStore(path.join(root, 'leases.json')),
  catalogForSlot: async (slotId) => ({
    slotId,
    project: 'app',
    machine: 'fixture',
    capabilities: [SIMULATOR],
  }),
  runAction: async (_slotId, ref) => ({
    ok: !(stopFails && ref.kind === 'slot-action' && ref.actionId === 'stop'),
  }),
  assertTargetAvailable: (input) => assertDeviceTargetAvailable(input),
});
registerRuntimeCapabilityRegistry(registry);

/** `extra` slots have no status row: only the pool knows them. */
function writePool(extra: Array<{ id: string; device: Record<string, unknown> }> = []): void {
  const slot = (id: string, device: Record<string, unknown>) => ({
    id,
    enabled: true,
    repo: root,
    resources: { 'ios-sim': device },
  });
  writeFileSync(
    path.join(root, 'pool/fixture.json'),
    JSON.stringify({
      schema_version: 2,
      machine: 'fixture',
      project: 'app',
      platform: 'mobile',
      os: 'darwin',
      host: 'localhost',
      slots: [slot('ios', { udid: 'OWN' }), ...extra.map(({ id, device }) => slot(id, device))],
    }),
  );
}
beforeEach(() => writePool());

const SPARE = directSlotDevice({ slotId: 'direct@fixture', resourceId: 'udid=SPARE' })!;
const offered = async () =>
  (await readMachine('fixture', ['ios'], true)).devices.flatMap(({ device }) =>
    device.direct ? [device.canonicalId] : [],
  );
const sendRunToSpare = () =>
  registry.acquire({
    slotId: 'ios',
    capabilityId: 'ios-simulator',
    ownerRunId: 'run-1',
    parameters: { simulator: 'sim-SPARE' },
    proofRequirement: { capabilityId: 'ios-simulator', reason: 'proof', mode: 'state' },
  });

test('a run sent to a device no slot configures keeps people off it until it ends', async () => {
  assert.deepEqual(await offered(), ['SPARE']);
  const entry = await assertDirectDevice(SPARE);
  assert.equal(await directUseEnded(SPARE, entry), null);

  assert.equal((await sendRunToSpare()).ok, true);
  assert.deepEqual(await offered(), []);
  await assert.rejects(readDeviceReach(SPARE), /STALE_CONTROL_EPOCH: .*belongs to ios/);
  assert.match((await directUseEnded(SPARE, entry)) ?? '', /now belongs to ios/);

  await registry.release({ slotId: 'ios', ownerRunId: 'run-1', keepWarm: false });
  assert.deepEqual(await offered(), ['SPARE']);
});

test('a device whose cleanup failed stays with its run until the cleanup succeeds', async () => {
  assert.equal((await sendRunToSpare()).ok, true);
  stopFails = true;
  await registry.release({ slotId: 'ios', ownerRunId: 'run-1', keepWarm: false });
  assert.deepEqual(await offered(), []);
  stopFails = false;
  await registry.release({ slotId: 'ios', ownerRunId: 'run-1', keepWarm: false });
  assert.deepEqual(await offered(), ['SPARE']);
});

test('a run is not sent to a device a person controls directly', async () => {
  const { deviceKey, slotIds, direct } = await readDeviceReach(SPARE);
  raiseDeviceFence({ controlId: 'c1', deviceKey, slotIds, direct });
  try {
    const refused = await sendRunToSpare();
    assert.equal(refused.ok, false);
    // The same answer before a run lets go of the device it has.
    assert.equal(directFenceRefusal('fixture', 'ios', { udid: 'SPARE' })?.identity, 'SPARE');
    assert.equal(directFenceRefusal('fixture', 'ios', { udid: 'OWN' }), null);
    assert.match(JSON.stringify(refused), /DEVICE_FENCED_FOR_HUMAN: a person controls sim-SPARE/);
  } finally {
    liftDeviceFence('c1');
  }
  assert.equal((await sendRunToSpare()).ok, true);
  await registry.release({ slotId: 'ios', ownerRunId: 'run-1', keepWarm: false });
});

test('a slot without a status row, or one nobody can read, ends direct use', async () => {
  const entry = await assertDirectDevice(SPARE);
  writePool([{ id: 'new', device: { udid: 'SPARE' } }]);
  assert.deepEqual(await offered(), []);
  assert.match((await directUseEnded(SPARE, entry)) ?? '', /now belongs to new/);

  writePool([{ id: 'broken', device: { $shared: 'not-there' } }]);
  assert.deepEqual(await offered(), []);
  assert.match((await directUseEnded(SPARE, entry)) ?? '', /broken.*/);
});

test('a running direct stream ends when a slot takes its device', async () => {
  const entry = await assertDirectDevice(SPARE);
  let ended = 0;
  const end = new Promise<void>((resolve) =>
    guardDirectCapture('direct@fixture:udid=SPARE', { device: SPARE, entry }, () => {
      ended++;
      resolve();
    }),
  );
  resourceRevisions.advance({ family: 'capabilities' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(ended, 0, 'a change elsewhere leaves it alone');

  writePool([{ id: 'new', device: { udid: 'SPARE' } }]);
  resourceRevisions.advance({ family: 'capabilities' });
  await end;
});
