// The dispatch disk floor against the real in-memory node health map: samples go in through
// updateMachineMetrics, exactly as node.metrics events and local collection deliver them.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type NodeMetricsSample,
  reattachHostLoad,
  slotDiskFloorBlocker,
  type SlotStatus,
} from '@farmslot/protocol';

import { getRecentEvents } from '../chat/copilot-observer.js';
import { classifyFailureText } from '../core/failure-patterns.js';
import { dispatchDiskFloorBytes } from '../fleet/node-disk.js';
import {
  getMachineHealth,
  markMachineOffline,
  updateMachineMetrics,
} from '../fleet/node-health.js';

import { withMachineRunCaps } from './slot-scoring/selection.js';
import {
  assertDispatchDiskRoom,
  assertRunDiskRoom,
  DispatchDiskFloorError,
  machineDiskFloorBlocker,
} from './disk-floor.js';

const GB = 1e9;
const gateway = ['node', 'dist/index.js'];
let sampleAt = Date.now() - 60_000;

function sample(freeGb: number | undefined): NodeMetricsSample {
  sampleAt += 1_000;
  return {
    cpuPercent: 5,
    memoryPercent: 5,
    memoryUsedGb: 1,
    memoryTotalGb: 16,
    diskPercent: 90,
    loadAvg1: 0,
    loadAvg5: 0,
    collectedAt: new Date(sampleAt).toISOString(),
    ...(freeGb === undefined
      ? {}
      : { diskFreeBytes: freeGb * GB, diskTotalBytes: 994 * GB, diskUsedPercent: 90 }),
  };
}

/** goku: a 40 GB root beside the /home volume that holds the farm. */
function smallRootSample(rootFreeGb: number, homeFreeGb = 224): NodeMetricsSample {
  const volume = (path: string, freeGb: number, totalGb: number) => ({
    path,
    freeBytes: freeGb * GB,
    totalBytes: totalGb * GB,
    usedPercent: Math.round((1 - freeGb / totalGb) * 100),
  });
  const volumes = [volume('/', rootFreeGb, 40), volume('/home', homeFreeGb, 230)].sort(
    (a, b) => a.freeBytes - b.freeBytes,
  );
  return {
    ...sample(undefined),
    diskFreeBytes: volumes[0].freeBytes,
    diskTotalBytes: volumes[0].totalBytes,
    diskUsedPercent: volumes[0].usedPercent,
    diskVolumes: volumes,
  };
}

const slot = (id: string, machine: string, enabled = true) =>
  ({
    slot: id,
    machine,
    project: 'demo',
    enabled,
    lifecycle: enabled ? 'ready' : 'disabled',
  }) satisfies Pick<SlotStatus, 'slot' | 'machine' | 'project' | 'enabled' | 'lifecycle'>;

test('the floor defaults to 50 GB, follows FARMSLOT_DISPATCH_DISK_FLOOR_GB and is off in tests', () => {
  assert.equal(dispatchDiskFloorBytes({}, gateway), 50 * GB);
  assert.equal(dispatchDiskFloorBytes({ FARMSLOT_DISPATCH_DISK_FLOOR_GB: '80' }, gateway), 80 * GB);
  assert.equal(dispatchDiskFloorBytes({ FARMSLOT_DISPATCH_DISK_FLOOR_GB: '0' }, gateway), 0);
  assert.equal(dispatchDiskFloorBytes({ FARMSLOT_DISPATCH_DISK_FLOOR_GB: 'x' }, gateway), 50 * GB);
  assert.equal(dispatchDiskFloorBytes({ NODE_TEST_CONTEXT: 'child' }, gateway), 0);
});

test('find-slot refuses a pinned or fully low-disk run with an infra reason before any claim', () => {
  const previous = process.env.FARMSLOT_DISPATCH_DISK_FLOOR_GB;
  process.env.FARMSLOT_DISPATCH_DISK_FLOOR_GB = '50';
  try {
    updateMachineMetrics('disk-full', sample(20));
    updateMachineMetrics('disk-roomy', sample(400));
    updateMachineMetrics('disk-unknown', sample(undefined));
    assert.equal(getMachineHealth('disk-full')?.diskFloorBytes, 50 * GB);

    assert.match(
      machineDiskFloorBlocker('disk-full') ?? '',
      /disk-full has 20 GB free, under the 50 GB/,
    );
    assert.equal(machineDiskFloorBlocker('disk-roomy'), null);
    // No byte telemetry yet (an older node) never blocks.
    assert.equal(machineDiskFloorBlocker('disk-unknown'), null);

    const slots = [slot('full-1', 'disk-full'), slot('roomy-1', 'disk-roomy')];
    assert.throws(
      () => assertDispatchDiskRoom(slots, 'full-1'),
      (error: unknown) =>
        error instanceof DispatchDiskFloorError &&
        /^Dispatch refused \(infra\): slot full-1 is pinned/.test(error.message) &&
        classifyFailureText(error.message)?.category === 'infra',
    );
    assert.doesNotThrow(() => assertDispatchDiskRoom(slots, 'roomy-1'));
    assert.doesNotThrow(() => assertDispatchDiskRoom(slots, undefined));
    assert.throws(
      () => assertRunDiskRoom({ project: 'demo', slotId: null, allowedSlots: ['full-1'] }, slots),
      /every candidate node is under the dispatch disk floor/,
    );
    assert.throws(
      () => assertDispatchDiskRoom([slot('full-1', 'disk-full')], undefined),
      DispatchDiskFloorError,
    );
    // A roomy node whose only slot is disabled cannot take the run: still refused.
    assert.throws(
      () =>
        assertRunDiskRoom({ project: 'demo', slotId: null, allowedSlots: [] }, [
          slot('full-1', 'disk-full'),
          slot('roomy-off', 'disk-roomy', false),
        ]),
      DispatchDiskFloorError,
    );

    // Automatic selection skips the low node even when the caller pinned, like a drain.
    const loads = withMachineRunCaps(
      [slot('full-1', 'disk-full'), slot('roomy-1', 'disk-roomy')] as SlotStatus[],
      undefined,
      true,
    );
    assert.equal(loads?.get('disk-full')?.skipped, true);
    assert.equal(loads?.has('disk-roomy'), false);

    // Freeing space lifts the refusal on the next sample; an offline node is not judged.
    updateMachineMetrics('disk-full', sample(120));
    assert.doesNotThrow(() => assertDispatchDiskRoom(slots, 'full-1'));
    updateMachineMetrics('disk-full', sample(10));
    markMachineOffline('disk-full');
    assert.equal(machineDiskFloorBlocker('disk-full'), null);
  } finally {
    if (previous === undefined) delete process.env.FARMSLOT_DISPATCH_DISK_FLOOR_GB;
    else process.env.FARMSLOT_DISPATCH_DISK_FLOOR_GB = previous;
  }
});

test('a small root beside a roomy workload volume does not refuse dispatch', () => {
  const previous = process.env.FARMSLOT_DISPATCH_DISK_FLOOR_GB;
  process.env.FARMSLOT_DISPATCH_DISK_FLOOR_GB = '50';
  try {
    const slots = [slot('small-root-1', 'small-root')];
    // The clients' slot picker reads the same health sample and must agree with the gateway.
    const clientBlocker = () => {
      const [entity] = reattachHostLoad(slots as SlotStatus[], [getMachineHealth('small-root')!]);
      return slotDiskFloorBlocker(entity);
    };
    updateMachineMetrics('small-root', smallRootSample(16));
    assert.equal(clientBlocker(), null);
    // The root's own volume stays in the sample for the gauges and alerts.
    assert.equal(getMachineHealth('small-root')?.system?.diskVolumes?.[0].path, '/');
    // A root that only warns still leaves the workload volume in charge.
    updateMachineMetrics('small-root', smallRootSample(8));
    assert.equal(clientBlocker(), null);
    assert.doesNotThrow(() => assertDispatchDiskRoom(slots, 'small-root-1'));
    assert.doesNotThrow(() => assertDispatchDiskRoom(slots, undefined));
    assert.equal(withMachineRunCaps(slots as SlotStatus[], undefined, true)?.size ?? 0, 0);
    updateMachineMetrics('small-root', smallRootSample(16, 30));
    assert.match(machineDiskFloorBlocker('small-root') ?? '', /has 30 GB free, under the 50 GB/);
    assert.match(clientBlocker() ?? '', /has 30 GB free, under the 50 GB/);
    updateMachineMetrics('small-root', smallRootSample(2));
    assert.match(clientBlocker() ?? '', /has 2\.0 GB free/);
    assert.match(machineDiskFloorBlocker('small-root') ?? '', /has 2\.0 GB free/);
  } finally {
    if (previous === undefined) delete process.env.FARMSLOT_DISPATCH_DISK_FLOOR_GB;
    else process.env.FARMSLOT_DISPATCH_DISK_FLOOR_GB = previous;
  }
});

test('a small root alert lowers by its free share, with the same hysteresis', () => {
  const alerts = () =>
    getRecentEvents().filter(
      (event) => event.type === 'node.disk-space' && event.summary.includes('root-alert'),
    ).length;
  const after = (rootFreeGb: number) => {
    updateMachineMetrics('root-alert', smallRootSample(rootFreeGb));
    return alerts();
  };
  assert.equal(after(16), 0);
  assert.equal(after(5), 1);
  // 17.5% free is only a warning, but not by the margin: hovering does not re-alert.
  assert.equal(after(7), 1);
  assert.equal(after(5), 1);
  // 22.5% clears critical by the margin, so the next critical drop alerts again.
  assert.equal(after(9), 1);
  assert.equal(after(5), 2);
  // Clear of critical, 26% free is ok but not by the margin; back to 24% is no new warning.
  assert.equal(after(10.4), 2);
  assert.equal(after(9.6), 2);
  // Full recovery, then a new warning.
  assert.equal(after(16), 2);
  assert.equal(after(9), 3);
});

test('a small disk that holds everything keeps the 5 GB hysteresis margin', () => {
  const alerts = (name: string) =>
    getRecentEvents().filter(
      (event) => event.type === 'node.disk-space' && event.summary.includes(name),
    ).length;
  for (const [name, withVolumes] of [
    ['only-volume', true],
    ['older-node', false],
  ] as const) {
    for (const freeGb of [49, 54, 49]) {
      const freeBytes = freeGb * GB;
      const totalBytes = 60 * GB;
      updateMachineMetrics(name, {
        ...sample(undefined),
        diskFreeBytes: freeBytes,
        diskTotalBytes: totalBytes,
        ...(withVolumes
          ? { diskVolumes: [{ path: '/', freeBytes, totalBytes, usedPercent: 10 }] }
          : {}),
      });
    }
    assert.equal(alerts(name), 1, name);
  }
});

test('disk alerts fire once per rise, survive offline flaps and clear only with hysteresis', () => {
  const alerts = () =>
    getRecentEvents().filter(
      (event) => event.type === 'node.disk-space' && event.summary.includes('disk-alert'),
    ).length;
  updateMachineMetrics('disk-alert', sample(400));
  assert.equal(alerts(), 0);
  updateMachineMetrics('disk-alert', sample(90));
  assert.equal(alerts(), 1);
  updateMachineMetrics('disk-alert', sample(40));
  assert.equal(alerts(), 2);
  // Hovering around 50 GB and an offline flap do not re-alert.
  updateMachineMetrics('disk-alert', sample(52));
  updateMachineMetrics('disk-alert', sample(49));
  markMachineOffline('disk-alert');
  updateMachineMetrics('disk-alert', sample(48));
  assert.equal(alerts(), 2);
  // Clearing 50 GB by the margin lowers the level; a new drop alerts again.
  updateMachineMetrics('disk-alert', sample(60));
  updateMachineMetrics('disk-alert', sample(45));
  assert.equal(alerts(), 3);
  assert.equal(
    classifyFailureText('worker log: our dispatch disk floor docs say...')?.patternId,
    undefined,
  );
});
