import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  NodeMetricsSample,
  NodeSystemMetrics,
  RecipeRuntimeCapabilityDeclaration,
} from '@farmslot/protocol';

import {
  getAllMachineHealth,
  getMachineHealth,
  getMachinePressureHistory,
  getMachineProcessInventory,
  getMachineProcessSamplerHealth,
  markMachineOnline,
  NODE_PRESSURE_HISTORY_LIMIT,
  updateMachineMetrics,
} from './node-health.js';

test('machine health preserves node capture capabilities across metrics updates', () => {
  const machine = `capability-node-${Date.now()}`;
  const capabilities: RecipeRuntimeCapabilityDeclaration[] = [
    {
      capability: 'capture.stream',
      status: 'supported',
      provider: 'capture-helper',
      platforms: ['macos'],
      modes: ['framed-h264'],
    },
    {
      capability: 'record.video',
      status: 'unsupported',
      provider: 'capture-helper',
      reason: 'capture-helper doctor failed',
    },
  ];
  const metrics: NodeSystemMetrics = {
    cpuPercent: 10,
    memoryPercent: 20,
    memoryUsedGb: 3,
    memoryTotalGb: 16,
    diskPercent: 30,
    loadAvg1: 1,
    loadAvg5: 1.2,
    collectedAt: new Date().toISOString(),
  };

  markMachineOnline(machine, capabilities);
  assert.deepEqual(getMachineHealth(machine)?.capabilities, capabilities);

  updateMachineMetrics(machine, metrics);
  assert.deepEqual(getMachineHealth(machine)?.capabilities, capabilities);
  assert.equal(getMachineHealth(machine)?.system?.cpuPercent, 10);

  // An older node took over and declares nothing.
  markMachineOnline(machine);
  assert.equal(getMachineHealth(machine)?.capabilities, undefined);
});

test('a first failed process attempt publishes sampler health without creating a census', () => {
  const machine = `failed-census-node-${Date.now()}`;
  const collectedAt = new Date().toISOString();
  const metrics: NodeMetricsSample = {
    cpuPercent: 10,
    memoryPercent: 20,
    memoryUsedGb: 3,
    memoryTotalGb: 16,
    diskPercent: 30,
    loadAvg1: 1,
    loadAvg5: 1,
    collectedAt,
    processInventory: {
      generation: 'failed-generation',
      sampleId: 1,
      collectedAt,
      processes: [],
      totalProcesses: 0,
      maxEntries: 256,
      truncated: false,
      failed: true,
      health: {
        attempts: 1,
        executions: 1,
        failures: 1,
        skippedBusy: 0,
        skippedCadence: 0,
        lastDurationMs: 4_000,
        lastError: 'ps timed out',
      },
    },
  };
  updateMachineMetrics(machine, metrics);
  assert.equal(getMachineProcessInventory(machine), undefined);
  assert.equal(getMachineProcessSamplerHealth(machine)?.lastError, 'ps timed out');
});

test('pressure history is bounded and rejects duplicate or out-of-order samples', () => {
  const machine = `history-node-${Date.now()}`;
  const base = Date.now() - NODE_PRESSURE_HISTORY_LIMIT * 1_000;
  for (let index = 0; index <= NODE_PRESSURE_HISTORY_LIMIT; index += 1) {
    updateMachineMetrics(machine, {
      cpuPercent: 10 + (index % 80),
      memoryPercent: 20,
      memoryUsedGb: 3,
      memoryTotalGb: 16,
      diskPercent: 30,
      loadAvg1: 1,
      loadAvg5: 1,
      cpuCores: 10,
      collectedAt: new Date(base + index * 1_000).toISOString(),
    });
  }
  const history = getMachinePressureHistory(machine);
  assert.equal(history.length, NODE_PRESSURE_HISTORY_LIMIT);
  assert.equal(history[0].cpuPercent, 11);
  assert.equal(history.at(-1)?.cpuPercent, 50);

  updateMachineMetrics(machine, {
    cpuPercent: 99,
    memoryPercent: 99,
    memoryUsedGb: 15,
    memoryTotalGb: 16,
    diskPercent: 99,
    loadAvg1: 99,
    loadAvg5: 99,
    collectedAt: new Date(base).toISOString(),
  });
  assert.equal(getMachinePressureHistory(machine).at(-1)?.cpuPercent, 50);
});

test('malformed first live sample does not authorize a restored ring', () => {
  const machine = `malformed-live-node-${Date.now()}`;
  const collectedAt = new Date().toISOString();
  updateMachineMetrics(machine, {
    cpuPercent: 10,
    memoryPercent: 20,
    memoryUsedGb: 3,
    memoryTotalGb: 16,
    diskPercent: 30,
    loadAvg1: 1,
    loadAvg5: 1,
    pressure: { cpu: 2, memory: 0.2, disk: 0.3, load1: 0.1 },
    collectedAt,
  });
  assert.equal(getMachinePressureHistory(machine).length, 0);

  updateMachineMetrics(machine, {
    cpuPercent: 10,
    memoryPercent: 20,
    memoryUsedGb: 3,
    memoryTotalGb: 16,
    diskPercent: 30,
    loadAvg1: 25,
    loadAvg5: 20,
    pressure: { cpu: 0.1, memory: 0.2, disk: 0.3, load1: 2.5, load5: 2 },
    collectedAt: new Date(Date.now() + 1_000).toISOString(),
  });
  assert.equal(getMachinePressureHistory(machine).length, 1);
  assert.equal(getMachinePressureHistory(machine)[0].pressure.load1, 2.5);
});

test('node restart replaces process generation and stale same-generation samples cannot regress it', () => {
  const machine = `restart-node-${Date.now()}`;
  const metrics = (
    generation: string,
    sampleId: number,
    collectedAt: string,
  ): NodeMetricsSample => ({
    cpuPercent: 10,
    memoryPercent: 20,
    memoryUsedGb: 3,
    memoryTotalGb: 16,
    diskPercent: 30,
    loadAvg1: 1,
    loadAvg5: 1,
    collectedAt,
    processInventory: {
      generation,
      sampleId,
      collectedAt,
      processes: [
        {
          pid: 42,
          ppid: 1,
          cpuPercent: 1,
          rssBytes: 1024,
          elapsedSeconds: 10,
          executable: 'node',
        },
      ],
      totalProcesses: 1,
      maxEntries: 256,
      truncated: false,
      health: {
        attempts: sampleId,
        executions: sampleId,
        failures: 0,
        skippedBusy: 0,
        skippedCadence: 0,
        lastDurationMs: 1,
      },
    },
  });
  const now = Date.now();
  updateMachineMetrics(machine, metrics('generation-a', 2, new Date(now).toISOString()));
  updateMachineMetrics(machine, metrics('generation-a', 1, new Date(now + 1_000).toISOString()));
  assert.equal(getMachineProcessInventory(machine)?.sampleId, 2);
  assert.equal('processInventory' in (getMachineHealth(machine)?.system ?? {}), false);
  const failed = metrics('generation-a', 3, new Date(now + 1_500).toISOString());
  failed.processInventory!.processes = [];
  failed.processInventory!.totalProcesses = 0;
  failed.processInventory!.health.failures = 1;
  failed.processInventory!.health.lastError = 'ps timed out';
  updateMachineMetrics(machine, failed);
  assert.equal(getMachineProcessInventory(machine)?.sampleId, 2);
  assert.equal(getMachineProcessInventory(machine)?.processes.length, 1);
  assert.equal(getMachineProcessInventory(machine)?.health.lastError, 'ps timed out');
  updateMachineMetrics(machine, metrics('generation-b', 1, new Date(now + 2_000).toISOString()));
  assert.equal(getMachineProcessInventory(machine)?.generation, 'generation-b');
});

test('provider PATH drift remains a node health failure visible to fleet readers', () => {
  const machine = `provider-drift-${Date.now()}`;
  const metrics: NodeMetricsSample = {
    cpuPercent: 1,
    memoryPercent: 2,
    memoryUsedGb: 1,
    memoryTotalGb: 16,
    diskPercent: 3,
    loadAvg1: 0,
    loadAvg5: 0,
    collectedAt: new Date().toISOString(),
    providerCliHealth: [
      {
        root: '/fixture/provider',
        packageName: '@fixture/provider',
        expectedVersion: '1.2.3',
        ok: false,
        checkedAt: new Date().toISOString(),
        reason: 'non-interactive fixture-tool: 1.0.0, expected 1.2.3',
        binaries: [],
      },
    ],
  };
  updateMachineMetrics(machine, metrics);
  assert.equal(getMachineHealth(machine)?.headroom, 'red');
  assert.equal(getMachineHealth(machine)?.providerCliHealth?.[0].ok, false);
  assert.equal(
    getAllMachineHealth().find((health) => health.machine === machine)?.providerCliHealth?.[0]
      .reason,
    metrics.providerCliHealth?.[0].reason,
  );
  metrics.providerCliHealth![0].ok = true;
  updateMachineMetrics(machine, metrics);
  assert.equal(getMachineHealth(machine)?.headroom, 'green');
  metrics.providerCliHealth![0].ok = false;
  metrics.providerCliHealth![0].status = 'probe-timeout';
  metrics.providerCliHealth![0].reason = 'Probe timed out under load';
  updateMachineMetrics(machine, metrics);
  assert.equal(getMachineHealth(machine)?.headroom, 'yellow');
  assert.equal(
    getAllMachineHealth().find((health) => health.machine === machine)?.providerCliHealth?.[0]
      .status,
    'probe-timeout',
  );
  metrics.cpuPercent = 99;
  updateMachineMetrics(machine, metrics);
  assert.equal(getMachineHealth(machine)?.headroom, 'red', 'real resource pressure is preserved');
  metrics.cpuPercent = 1;
  metrics.providerCliHealth![0].confirmedMismatch = {
    checkedAt: '2026-10-16T00:00:00.000Z',
    reason: '1.0.0, expected 1.2.3',
  };
  updateMachineMetrics(machine, metrics);
  assert.equal(getMachineHealth(machine)?.headroom, 'red', 'confirmed drift survives a timeout');
});

test('failed dev worker verification is a fleet health failure until a successful probe', () => {
  const machine = 'worker-verify-fixture';
  const metrics: NodeMetricsSample = {
    cpuPercent: 1,
    memoryPercent: 2,
    memoryUsedGb: 1,
    memoryTotalGb: 16,
    diskPercent: 3,
    loadAvg1: 0,
    loadAvg5: 0,
    collectedAt: new Date().toISOString(),
    workerCliHealth: {
      ok: false,
      checkedAt: new Date().toISOString(),
      reason: 'tmux server unresponsive on fixture',
    },
  };
  updateMachineMetrics(machine, metrics);
  assert.equal(getMachineHealth(machine)?.headroom, 'red');
  assert.equal(
    getAllMachineHealth().find((item) => item.machine === machine)?.workerCliHealth?.reason,
    metrics.workerCliHealth?.reason,
  );
  assert(!('workerCliHealth' in getMachineHealth(machine)!.system!));
  metrics.workerCliHealth!.ok = true;
  metrics.workerCliHealth!.reason = undefined;
  updateMachineMetrics(machine, metrics);
  assert.equal(getMachineHealth(machine)?.headroom, 'green');

  // A reconnect drops a pass and keeps a failure; the node's next sample decides.
  markMachineOnline(machine);
  assert.equal(getMachineHealth(machine)?.workerCliHealth, undefined);
  metrics.workerCliHealth!.ok = false;
  updateMachineMetrics(machine, metrics);
  markMachineOnline(machine);
  assert.equal(getMachineHealth(machine)?.workerCliHealth?.ok, false);
  const { workerCliHealth: _receipt, ...unverified } = metrics;
  updateMachineMetrics(machine, unverified);
  assert.equal(getMachineHealth(machine)?.workerCliHealth, undefined);
});

test('TCP pressure sets warning and critical fleet headroom without masking other pressure', () => {
  const base: NodeSystemMetrics = {
    cpuPercent: 1,
    memoryPercent: 1,
    memoryUsedGb: 1,
    memoryTotalGb: 16,
    diskPercent: 1,
    loadAvg1: 0,
    loadAvg5: 0,
    collectedAt: new Date().toISOString(),
  };
  for (const [total, severity, headroom] of [
    [4, 'ok', 'green'],
    [5, 'warning', 'yellow'],
    [8, 'critical', 'red'],
  ] as const) {
    updateMachineMetrics('tcp-fixture', {
      ...base,
      tcp: {
        established: total,
        timeWait: 0,
        total,
        ephemeralFirst: 40000,
        ephemeralLast: 40009,
        ephemeralCapacity: 10,
        warningThreshold: 5,
        criticalThreshold: 8,
        severity,
        topProcesses: [],
        collectedAt: base.collectedAt,
      },
    });
    assert.equal(getMachineHealth('tcp-fixture')?.headroom, headroom);
  }
});
