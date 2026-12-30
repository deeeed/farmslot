// The DISPATCH step's hold through the real step admission and node health map.
import assert from 'node:assert/strict';
import test from 'node:test';

import { updateMachineMetrics } from '../fleet/node-health.js';
import { createRun, deleteRun, getRun, updateRun, updateRunStep } from '../runs/store.js';

import { holdForHostEgress } from './host-egress-hold.js';

const report = (status: 'ok' | 'down') =>
  updateMachineMetrics('hold-host', {
    cpuPercent: 5,
    memoryPercent: 5,
    memoryUsedGb: 1,
    memoryTotalGb: 16,
    diskPercent: 5,
    loadAvg1: 0,
    loadAvg5: 0,
    collectedAt: new Date().toISOString(),
    egress: {
      status,
      checkedAt: new Date().toISOString(),
      targets: [{ target: 'a:443', ok: status === 'ok', stage: 'connect', error: 'TIMEOUT' }],
    },
  });

test('a worker launch waits for its host network, and stops waiting when the run does', async (t) => {
  const run = createRun({
    project: 'farmslot-farm',
    flowType: 'dev',
    mode: 'autonomous',
    ticketOrPr: `EGRESS-HOLD-${Date.now()}`,
  });
  t.after(async () => {
    updateRun(run.id, { status: 'cancelled', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
  });
  updateRunStep(run.id, 'dispatch', { status: 'running', detail: 'before' });
  const detail = () => getRun(run.id)?.steps.find((step) => step.name === 'dispatch')?.detail;
  let wanted = true;
  const hold = (machine?: string) =>
    holdForHostEgress(
      run.id,
      'dispatch',
      machine,
      () => {},
      () => wanted,
      5,
    );

  report('ok');
  assert.equal(await hold('hold-host'), true);
  assert.equal(await hold(undefined), true);
  assert.equal(detail(), 'before');

  report('down');
  const launch = hold('hold-host');
  assert.match(detail() ?? '', /^Held until the network recovers: host hold-host/);
  report('ok');
  assert.equal(await launch, true);
  assert.equal(detail(), 'before');

  report('down');
  const abandoned = hold('hold-host');
  wanted = false;
  assert.equal(await abandoned, false);
});
