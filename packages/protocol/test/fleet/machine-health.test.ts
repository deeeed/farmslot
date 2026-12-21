import assert from 'node:assert/strict';
import test from 'node:test';

import type { MachineHealth } from '../../src/contracts/slots.js';
import { DISK_GB } from '../../src/fleet/disk-space.js';
import { isFleetMachineUnhealthy } from '../../src/fleet/machine-health.js';

function machine(overrides: Partial<MachineHealth> = {}): MachineHealth {
  return { machine: 'mac-1', online: true, headroom: 'green', ...overrides };
}

function withFreeDisk(freeGb: number): MachineHealth {
  return machine({
    system: {
      cpuPercent: 10,
      memoryPercent: 10,
      memoryUsedGb: 1,
      memoryTotalGb: 10,
      diskPercent: 80,
      loadAvg1: 0,
      loadAvg5: 0,
      collectedAt: '2026-12-21T00:00:00.000Z',
      diskFreeBytes: freeGb * DISK_GB,
      diskTotalBytes: 200 * DISK_GB,
    },
  });
}

test('a Fleet host is unhealthy when offline, short on headroom, or failing a CLI check', () => {
  assert.equal(isFleetMachineUnhealthy(undefined), false);
  assert.equal(isFleetMachineUnhealthy(machine()), false);
  assert.equal(isFleetMachineUnhealthy(machine({ online: false })), true);
  assert.equal(isFleetMachineUnhealthy(machine({ headroom: 'yellow' })), true);
  assert.equal(
    isFleetMachineUnhealthy(
      machine({
        providerCliHealth: [
          { root: '/opt/cli', packageName: 'cli', expectedVersion: '1.0.0', ok: false },
        ],
      }),
    ),
    true,
  );
  assert.equal(
    isFleetMachineUnhealthy(
      machine({ workerCliHealth: { ok: false, checkedAt: '2026-12-21T00:00:00.000Z' } }),
    ),
    true,
  );
});

test('a disk alert alone makes a green-headroom host unhealthy', () => {
  assert.equal(isFleetMachineUnhealthy(withFreeDisk(150)), false);
  assert.equal(isFleetMachineUnhealthy(withFreeDisk(40)), true);
});
