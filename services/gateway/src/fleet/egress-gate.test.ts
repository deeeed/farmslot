// Outbound network health through the real node health map: samples go in through
// updateMachineMetrics, as node.metrics events and local collection deliver them.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isFleetMachineUnhealthy,
  type NodeEgressHealth,
  type NodeMetricsSample,
  type SlotStatus,
} from '@farmslot/protocol';

import { getRecentEvents } from '../chat/copilot-observer.js';
import { withMachineRunCaps } from '../dispatch/slot-scoring/selection.js';

import { hostEgressBlocker } from './egress-gate.js';
import { getMachineHealth, markMachineOffline, updateMachineMetrics } from './node-health.js';

function egress(status: NodeEgressHealth['status'], checkedAt = new Date()): NodeEgressHealth {
  const failed = { ok: false, stage: 'dns', error: 'ENOTFOUND' } as const;
  return {
    status,
    checkedAt: checkedAt.toISOString(),
    targets: [
      { target: 'a.example:443', ...(status === 'ok' ? { ok: true } : failed) },
      { target: 'b.example:443', ...(status === 'down' ? failed : { ok: true }) },
    ],
  };
}

const sample = (health?: NodeEgressHealth): NodeMetricsSample => ({
  cpuPercent: 5,
  memoryPercent: 5,
  memoryUsedGb: 1,
  memoryTotalGb: 16,
  diskPercent: 5,
  loadAvg1: 0,
  loadAvg5: 0,
  collectedAt: new Date().toISOString(),
  ...(health ? { egress: health } : {}),
});
const warnings = (machine: string) =>
  getRecentEvents(200).filter(
    (event) => event.type === 'node.egress' && event.summary.includes(`Node ${machine} `),
  );

test('a down host is blocked and warned about once, until it recovers', () => {
  updateMachineMetrics('net-a', sample());
  assert.equal(hostEgressBlocker('net-a'), null, 'no reading never blocks');
  updateMachineMetrics('net-a', sample(egress('ok')));
  assert.equal(warnings('net-a').length, 0);

  updateMachineMetrics('net-a', sample(egress('down')));
  updateMachineMetrics('net-a', sample(egress('down')));
  // An older node's sample without a check does not hide the outage or raise it again.
  updateMachineMetrics('net-a', sample());
  updateMachineMetrics('net-a', sample(egress('down')));
  assert.match(
    hostEgressBlocker('net-a') ?? '',
    /host net-a has no outbound network \(a\.example:443 dns ENOTFOUND, b\.example:443/,
  );
  assert.equal(warnings('net-a').length, 1);
  assert.equal(warnings('net-a')[0]?.severity, 'error');
  assert.equal(isFleetMachineUnhealthy(getMachineHealth('net-a')), true);

  updateMachineMetrics('net-a', sample(egress('ok')));
  assert.equal(hostEgressBlocker('net-a'), null);
  assert.equal(isFleetMachineUnhealthy(getMachineHealth('net-a')), false);
});

test('a degraded, stale or disconnected host is not blocked', () => {
  updateMachineMetrics('net-b', sample(egress('degraded')));
  assert.equal(hostEgressBlocker('net-b'), null);
  assert.equal(warnings('net-b')[0]?.severity, 'warn');

  updateMachineMetrics('net-b', sample(egress('down', new Date(Date.now() - 6 * 60_000))));
  assert.equal(hostEgressBlocker('net-b'), null, 'a canary that stopped must not hold work');

  updateMachineMetrics('net-b', sample(egress('down')));
  assert.ok(hostEgressBlocker('net-b'));
  markMachineOffline('net-b');
  assert.equal(hostEgressBlocker('net-b'), null);
});

test('selection skips a down host for pinned and automatic runs alike', () => {
  updateMachineMetrics('net-c', sample(egress('down')));
  updateMachineMetrics('net-d', sample(egress('ok')));
  const slots = ['net-c', 'net-d'].map((machine) => ({ slot: machine, machine }) as SlotStatus);
  for (const pinned of [true, false]) {
    const loads = withMachineRunCaps(slots, undefined, pinned);
    assert.equal(loads?.get('net-c')?.skipped, true);
    assert.match(loads?.get('net-c')?.reason ?? '', /waits for the network: host net-c/);
    assert.equal(loads?.has('net-d'), false);
  }
});
