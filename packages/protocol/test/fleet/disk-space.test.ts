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

test('a small volume is judged by share, every other one by free bytes', () => {
  // A 995 GB macOS volume keeps the absolute limits.
  assert.equal(diskAlertLevel(51 * GB, 995 * GB), 'warn');
  assert.equal(diskAlertLevel(45 * GB, 995 * GB), 'critical');
  // Any volume that could hold the byte limits keeps them, matching the dispatch floor.
  assert.equal(diskAlertLevel(40 * GB, 150 * GB), 'critical');
  // A 42 GB Linux root is judged by its own size.
  assert.equal(diskAlertLevel(16 * GB, 42 * GB), 'ok');
  assert.equal(diskAlertLevel(9 * GB, 42 * GB), 'warn');
  assert.equal(diskAlertLevel(4 * GB, 42 * GB), 'critical');
});

test('disk status picks the volume that matters, not the one with the fewest bytes', () => {
  const volume = (path: string, freeGb: number, totalGb: number) => ({
    path,
    freeBytes: freeGb * GB,
    totalBytes: totalGb * GB,
    usedPercent: Math.round((1 - freeGb / totalGb) * 100),
  });
  const host = (volumes: ReturnType<typeof volume>[]) => {
    const base = machine('goku', volumes[0].freeBytes / GB);
    return { ...base, system: { ...base.system!, diskVolumes: volumes } };
  };
  const roomy = host([volume('/', 16, 42), volume('/home', 196, 230)]);
  assert.equal(machineDiskAlertText(roomy), null);
  assert.equal(machineDiskStatus(roomy)?.path, '/home');
  // A full workload partition alerts even though the healthy root has fewer bytes free.
  const fullHome = host([volume('/', 16, 42), volume('/home', 30, 230)]);
  assert.equal(machineDiskAlertText(fullHome), 'disk critical: 30 GB free of 230 GB (87% used)');
  assert.equal(machineDiskStatus(fullHome)?.path, '/home');
  // A nearly full root still alerts beside a roomy home.
  const fullRoot = host([volume('/', 2, 42), volume('/home', 196, 230)]);
  assert.equal(machineDiskStatus(fullRoot)?.level, 'critical');
  assert.equal(machineDiskStatus(fullRoot)?.path, '/');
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
