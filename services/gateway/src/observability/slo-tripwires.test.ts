// The tripwires on a real performance recorder and real machine-health records, with only the
// clock passed in.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DISK_GB, type MachineHealth } from '@farmslot/protocol';
import { HISTOGRAM_METRICS, PerformanceRecorder } from '@farmslot/protocol/performance';

import { SloTripwires, TRIPWIRE_LIMITS, type TripwireType } from './slo-tripwires.js';

const POLL_MS = 30_000;
const MIB = 1024 * 1024;

function harness() {
  const metrics = new PerformanceRecorder('gateway');
  const alerts: Array<[TripwireType, string]> = [];
  const tripwires = new SloTripwires(metrics, (type, summary) => alerts.push([type, summary]));
  let now = Date.parse('2026-12-30T00:00:00Z');
  return {
    metrics,
    alerts,
    tripwires,
    /** Advance `polls` monitor polls, running `each` before every check. */
    poll(polls: number, each: () => void = () => {}) {
      for (let i = 0; i < polls; i++) {
        now += POLL_MS;
        each();
        tripwires.checkRpc(now);
      }
    },
    disk(polls: number, read: () => MachineHealth[]) {
      for (let i = 0; i < polls; i++) {
        now += POLL_MS;
        tripwires.checkDisks(read(), now);
      }
    },
  };
}

function machine(
  name: string,
  volumes: Array<{ path: string; freeGb: number; totalGb: number }>,
  online = true,
): MachineHealth {
  return {
    machine: name,
    online,
    headroom: 'green',
    system: {
      cpuPercent: 1,
      memoryPercent: 1,
      memoryUsedGb: 1,
      memoryTotalGb: 8,
      diskPercent: 1,
      diskVolumes: volumes.map(({ path, freeGb, totalGb }) => ({
        path,
        freeBytes: freeGb * DISK_GB,
        totalBytes: totalGb * DISK_GB,
        usedPercent: Math.round((1 - freeGb / totalGb) * 100),
      })),
      loadAvg1: 0,
      loadAvg5: 0,
      collectedAt: '2026-12-30T00:00:00Z',
    },
  };
}

test('the payload, latency and loop limits are bounds the histograms count exactly', () => {
  const bounds = (name: keyof typeof HISTOGRAM_METRICS): readonly number[] =>
    HISTOGRAM_METRICS[name];
  assert(bounds('farmslot_rpc_response_bytes').includes(TRIPWIRE_LIMITS.payloadBytes));
  assert(bounds('farmslot_rpc_duration_seconds').includes(TRIPWIRE_LIMITS.latencySeconds));
  assert(bounds('farmslot_event_loop_lag_seconds').includes(TRIPWIRE_LIMITS.loopLagSeconds));
});

test('a runaway list payload alerts once, clears, and waits before it may alert again', () => {
  const { metrics, alerts, poll } = harness();
  const respond = (bytes: number) => () =>
    metrics.observe(
      'farmslot_rpc_response_bytes',
      { method: 'run.list', action_class: 'interactive-read' },
      bytes,
    );
  // Before the first poll: history is a baseline, never an alert.
  for (let i = 0; i < 50; i++) respond(31 * MIB)();
  poll(20, respond(2 * MIB));
  assert.deepEqual(alerts, []);

  poll(20, respond(31 * MIB));
  assert.deepEqual(alerts, [
    ['rpc.payload', 'RPC responses over 8 MiB in the last 5 minutes: run.list 3 times'],
  ]);

  // Quiet for the window, then back within the hour: cleared, but no second alert yet.
  poll(12, respond(2 * MIB));
  poll(20, respond(31 * MIB));
  assert.equal(alerts.length, 1);

  // It never stopped: once the quiet hour ends it alerts again, once.
  poll(120, respond(31 * MIB));
  assert.equal(alerts.length, 2);
});

test('slow reads alert by share of calls; slow commands and client reports do not', () => {
  const { metrics, alerts, poll } = harness();
  const call = (method: string, seconds: number, extra = {}) =>
    metrics.observe(
      'farmslot_rpc_duration_seconds',
      { method, action_class: 'interactive-read', ...extra },
      seconds,
    );
  poll(15, () => {
    call('slot.release', 60, { action_class: 'gate-action' });
    call('fleet.status', 9, { side: 'companion' });
    // One slow call in ten stays under the share.
    for (let i = 0; i < 9; i++) call('run.get', 0.1);
    call('run.get', 9);
  });
  assert.deepEqual(alerts, []);
  poll(11, () => {
    call('native.session.list', 9);
    call('native.session.list', 0.1);
  });
  assert.equal(alerts.length, 1);
  assert.match(alerts[0][1], /slower than 5s .*: native\.session\.list 50% of 10 calls$/);
});

test('event-loop stalls and requests waiting for a node share one queue alert', () => {
  const { metrics, alerts, poll } = harness();
  poll(1);
  poll(1, () => {
    for (let second = 0; second < 30; second++)
      metrics.observe('farmslot_event_loop_lag_seconds', {}, second % 2 ? 0.8 : 0.01);
    metrics.increment(
      'farmslot_node_wait_seconds_total',
      { method: 'fleet.status', kind: 'node' },
      1500,
    );
  });
  assert.deepEqual(alerts, [
    [
      'rpc.queue',
      'Gateway under queue pressure in the last 5 minutes: the event loop stalled over 0.5s in 50% of seconds, on average 5.0 requests waited for a node to reconnect',
    ],
  ]);
});

test('late polls spread node waits over the time that really passed', () => {
  const metrics = new PerformanceRecorder('gateway');
  const alerts: string[] = [];
  const tripwires = new SloTripwires(metrics, (_type, summary) => alerts.push(summary));
  tripwires.checkRpc(0);
  // Two requests waiting on average, over ten minutes between polls.
  metrics.increment('farmslot_node_wait_seconds_total', { kind: 'node' }, 1200);
  tripwires.checkRpc(10 * 60_000);
  assert.deepEqual(alerts, []);
});

test('a reset recorder starts a new baseline', async () => {
  const { metrics, alerts, poll } = harness();
  const respond = () =>
    metrics.observe('farmslot_rpc_response_bytes', { method: 'run.list' }, 31 * MIB);
  poll(1, respond);
  await new Promise((resolve) => setTimeout(resolve, 2));
  metrics.resetScope();
  poll(1, () => {
    for (let i = 0; i < 5; i++) respond();
  });
  assert.deepEqual(alerts, []);
});

test('a disk that will soon be full alerts once and clears when the drop ages out', () => {
  const { alerts, disk } = harness();
  let free = 60;
  const read = () => [
    machine('mac', [{ path: '/', freeGb: free, totalGb: 995 }]),
    // The same loss on a roomy volume is hours from full.
    machine('roomy', [{ path: '/', freeGb: 740 + free, totalGb: 995 }]),
  ];
  disk(5, read);
  disk(10, () => {
    free -= 2;
    return read();
  });
  assert.equal(alerts.length, 1);
  assert.match(alerts[0][1], /^Disk space is falling fast: mac \/ lost 1\d GB in 15 minutes/);
  disk(125, read);
  assert.equal(alerts.length, 1);
  disk(5, () => {
    free -= 3;
    return read();
  });
  assert.equal(alerts.length, 2);
});

test('disk churn, an offline node and a steady small root partition stay quiet', () => {
  const { alerts, disk } = harness();
  let poll = 0;
  disk(60, () => {
    poll++;
    return [
      machine('goku', [
        { path: '/', freeGb: 16 + (poll % 2), totalGb: 42 },
        { path: '/home', freeGb: 196 - (poll % 4), totalGb: 230 },
      ]),
      machine('gone', [{ path: '/', freeGb: 100 - poll, totalGb: 500 }], false),
    ];
  });
  assert.deepEqual(alerts, []);
});
