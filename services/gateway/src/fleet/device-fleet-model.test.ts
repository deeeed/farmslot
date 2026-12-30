import assert from 'node:assert/strict';
import test from 'node:test';

import type { DeviceInventoryEntry } from '@farmslot/protocol';

import { directSlotDevice, type SlotDevice } from '../device-control/slot-devices.js';
import {
  acquireShared,
  DEVICE,
  sharedFixture,
} from '../runtime-capabilities/shared-devices/fixture.test-support.js';

import {
  buildFleetDevices,
  deviceReach,
  directBinding,
  directDeviceOwners,
  sharedLeaseView,
} from './device-fleet-model.js';

const row = (
  platform: 'ios' | 'android',
  key: DeviceInventoryEntry['key'],
  identity: string,
  name: string,
  state: string,
): DeviceInventoryEntry => ({ platform, key, identity, name, state });
const device = (
  slotId: string,
  platform: 'ios' | 'android',
  extra: Partial<SlotDevice>,
): SlotDevice => ({
  slotId,
  machine: 'm',
  resourceId: platform === 'ios' ? 'ios-sim' : 'android',
  platform,
  physicalId: `device:m:${slotId}`,
  ...extra,
});

test('one physical device is one entry, however many rows and slots name it', () => {
  const devices = buildFleetDevices(
    'm',
    [
      row('ios', 'udid', 'UDID-1', 'iPhone A', 'Booted'),
      row('ios', 'simulator', 'iPhone A', 'iPhone A', 'Booted'),
      row('ios', 'udid', 'UDID-2', 'Twin', 'Shutdown'),
      row('ios', 'udid', 'UDID-3', 'Twin', 'Shutdown'),
      row('android', 'adb_serial', 'emulator-5554', 'Pixel', 'device'),
      row('android', 'avd', 'pixel-avd', 'pixel-avd', 'available'),
    ],
    [
      device('s1', 'ios', { identity: { key: 'udid', value: 'UDID-1' } }),
      device('s2', 'ios', { identity: { key: 'simulator', value: 'iPhone A' } }),
      // Two simulators share this title, so a name alone must not pick one of them.
      device('s3', 'ios', { identity: { key: 'simulator', value: 'Twin' } }),
      device('s4', 'android', {
        identity: { key: 'adb_serial', value: 'emulator-5554' },
        avd: 'pixel-avd',
      }),
    ],
  ).map(({ device: { id, running, state, slots } }) => ({
    id,
    running,
    state,
    slots: slots.map(({ slotId }) => slotId),
  }));
  assert.deepEqual(
    devices.sort((a, b) => a.id.localeCompare(b.id)),
    [
      { id: 'm:emulator-5554', running: true, state: 'device', slots: ['s4'] },
      { id: 'm:Twin', running: false, state: null, slots: ['s3'] },
      { id: 'm:UDID-1', running: true, state: 'Booted', slots: ['s1', 's2'] },
      { id: 'm:UDID-2', running: false, state: 'Shutdown', slots: [] },
      { id: 'm:UDID-3', running: false, state: 'Shutdown', slots: [] },
    ].sort((a, b) => a.id.localeCompare(b.id)),
  );
});

test('a person holds the device itself, whatever name each slot gives it', () => {
  const simulator = (slotId: string, key: 'udid' | 'simulator', value: string, shared = false) =>
    device(slotId, 'ios', {
      identity: { key, value },
      ...(shared ? { shared: { ...DEVICE, dedicated: true } } : {}),
    });
  const entries = [
    row('ios', 'udid', 'UDID-1', 'iPhone A', 'Booted'),
    row('ios', 'simulator', 'iPhone A', 'iPhone A', 'Booted'),
    row('ios', 'udid', 'UDID-2', 'Twin', 'Shutdown'),
    row('ios', 'udid', 'UDID-3', 'Twin', 'Booted'),
  ];
  const byUdid = simulator('s1', 'udid', 'UDID-1');
  const byName = simulator('s2', 'simulator', 'iPhone A');
  // The node would pick the booted one of two with this title, so the fence must too.
  const twin = simulator('s3', 'simulator', 'Twin');
  const twinUdid = simulator('s4', 'udid', 'UDID-3');
  const borrower = simulator('s5', 'udid', 'UDID-1', true);
  const waiter = simulator('s6', 'udid', 'UDID-1', true);
  const all = [byUdid, byName, twin, twinUdid, borrower, waiter];
  const reach = (target: SlotDevice) => deviceReach(target, entries, all);

  assert.deepEqual(reach(byUdid), { deviceKey: 'm:UDID-1', slotIds: ['s1', 's2', 's5', 's6'] });
  assert.equal(reach(byName).deviceKey, 'm:UDID-1');
  assert.deepEqual(reach(twin), { deviceKey: 'm:UDID-3', slotIds: ['s3', 's4'] });
  // The shared window already keeps the other borrowers waiting; only private names are fenced.
  assert.deepEqual(reach(borrower).slotIds, ['s5', 's1', 's2']);
});

test('only a device no slot can mean is offered and accepted directly', () => {
  const entries = [
    row('ios', 'udid', 'OWNED', 'iPhone A', 'Booted'),
    row('ios', 'udid', 'FREE', 'Spare', 'Shutdown'),
    row('ios', 'udid', 'TWIN-1', 'Twin', 'Shutdown'),
    row('ios', 'udid', 'TWIN-2', 'Twin', 'Shutdown'),
    row('ios', 'udid', '00008130-001A2B3C4D5E6F70', 'Real phone', 'connected'),
    row('android', 'adb_serial', '1A2B3C4D', 'Pixel 9', 'device'),
    row('android', 'adb_serial', 'emulator-5556', 'sdk', 'device'),
    row('android', 'avd', 'spare-avd', 'spare-avd', 'available'),
  ];
  const configured = [
    device('s1', 'ios', { identity: { key: 'simulator', value: 'iPhone A' } }),
    // Neither twin runs, so this slot may mean either of them.
    device('s2', 'ios', { identity: { key: 'simulator', value: 'Twin' } }),
    // Nothing says which running emulator this AVD is.
    device('s3', 'android', { avd: 'pixel-avd' }),
  ];
  const offered = buildFleetDevices('m', entries, configured).flatMap(({ device: listed }) => {
    const direct = directBinding(listed, configured);
    return direct ? [[listed.name, direct.slotId, direct.resourceId]] : [];
  });
  assert.deepEqual(offered, [
    ['Pixel 9', 'direct@m', 'adb_serial=1A2B3C4D'],
    ['Spare', 'direct@m', 'udid=FREE'],
  ]);

  const owners = (resourceId: string) =>
    directDeviceOwners(directSlotDevice({ slotId: 'direct@m', resourceId })!, entries, configured)
      ?.slotIds;
  assert.deepEqual(owners('udid=FREE'), []);
  assert.deepEqual(owners('udid=OWNED'), ['s1']);
  // A name can come to mean another simulator, so it is no address.
  assert.equal(directSlotDevice({ slotId: 'direct@m', resourceId: 'simulator=Spare' }), undefined);
  assert.deepEqual(owners('udid=TWIN-1'), ['s2']);
  assert.deepEqual(owners('adb_serial=emulator-5556'), ['s3']);
  assert.equal(owners('udid=GONE'), undefined);
  assert.equal(owners('udid=00008130-001A2B3C4D5E6F70'), undefined);
});

test('a lease names its holder only to a caller who may read it', async (t) => {
  const fx = await sharedFixture(t);
  const registry = fx.open();
  await acquireShared(registry, 'slot-a', 'run-a-secret');
  await acquireShared(registry, 'slot-b', 'run-b', true);
  const view = async (owns: boolean) =>
    sharedLeaseView(await registry.snapshot(), DEVICE.physicalId, {
      owns: () => owns,
      runLabel: () => 'Secret task',
    })!;

  const mine = await view(true);
  assert.deepEqual(mine.holder, { label: 'Secret task', runId: 'run-a-secret', slotId: 'slot-a' });
  assert.equal(mine.waiters, 1);
  const foreign = await view(false);
  assert.deepEqual(foreign.holder, { redacted: true, label: 'another principal' });
  assert.doesNotMatch(JSON.stringify(foreign), /secret|slot-a|principal-run/i);

  fx.device.forced.set('uninstall-app', 'fail');
  await registry.release({ slotId: 'slot-a', ownerRunId: 'run-a-secret' });
  assert.match((await view(true)).quarantineReason ?? '', /uninstall-app/);
  const hidden = await view(false);
  assert.equal(hidden.state, 'quarantined');
  assert.doesNotMatch(JSON.stringify(hidden), /uninstall|secret|slot-a/i);
});
