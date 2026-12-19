import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { MachineHealth, SlotStatus } from '../../src/contracts/slots.js';
import {
  diskAlertLevel,
  machineDiskAlertText,
  machineDiskStatus,
  slotDiskFloorBlocker,
} from '../../src/fleet/disk-space.js';
import { reattachHostLoad } from '../../src/fleet/host-load.js';

const GB = 1e9;

test('disk alert thresholds: warn under 100 GB, critical under 50 GB', () => {
  assert.equal(diskAlertLevel(100 * GB), 'ok');
  assert.equal(diskAlertLevel(100 * GB - 1), 'warn');
  assert.equal(diskAlertLevel(50 * GB), 'warn');
  assert.equal(diskAlertLevel(50 * GB - 1), 'critical');
  assert.equal(diskAlertLevel(0), 'critical');
});

function machine(name: string, freeGb: number | undefined, online = true): MachineHealth {
  return {
    machine: name,
    online,
    headroom: 'green',
    diskFloorBytes: 50 * GB,
    system: {
      cpuPercent: 10,
      memoryPercent: 10,
      memoryUsedGb: 1,
      memoryTotalGb: 10,
      diskPercent: 98,
      loadAvg1: 0,
      loadAvg5: 0,
      collectedAt: new Date().toISOString(),
      ...(freeGb === undefined
        ? {}
        : { diskFreeBytes: freeGb * GB, diskTotalBytes: 994 * GB, diskUsedPercent: 98 }),
    },
  };
}

test('machine disk status needs byte telemetry from an online node', () => {
  assert.equal(machineDiskStatus(machine('a', undefined)), null);
  assert.equal(machineDiskStatus(machine('a', 20, false)), null);
  assert.equal(machineDiskStatus(machine('a', 20))?.level, 'critical');
  assert.equal(
    machineDiskAlertText(machine('a', 20)),
    'disk critical: 20 GB free of 994 GB (98% used)',
  );
  assert.equal(machineDiskAlertText(machine('a', 400)), null);
});

test('reattached host load carries free bytes and the floor, and the floor blocks below it', () => {
  const entity = { slot: 's1', machine: 'full' } as Pick<SlotStatus, 'slot' | 'machine'>;
  const [full] = reattachHostLoad([entity as SlotStatus], [machine('full', 20)]);
  assert.equal(full.hostLoad?.diskFreeBytes, 20 * GB);
  assert.equal(full.hostLoad?.diskFloorBytes, 50 * GB);
  assert.match(slotDiskFloorBlocker(full) ?? '', /node full has 20 GB free, under the 50 GB/);
  const [roomy] = reattachHostLoad(
    [{ ...entity, machine: 'roomy' } as SlotStatus],
    [machine('roomy', 60)],
  );
  assert.equal(slotDiskFloorBlocker(roomy), null);
  // A node that has not reported bytes is never refused.
  const [unknown] = reattachHostLoad(
    [{ ...entity, machine: 'old' } as SlotStatus],
    [machine('old', undefined)],
  );
  assert.equal(slotDiskFloorBlocker(unknown), null);
});
