// Gateway pre-restart drain through the real run-engine drive loop. Only step bodies are
// replaced, by gates the test opens; admission, census and expiry are the production owner.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { FLOW_STEPS, PipelineSteps as S, type Run } from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import {
  beginGatewayDrain,
  cancelGatewayDrain,
  gatewayDrainStatus,
} from '../core/gateway-drain.js';

import { makeRun } from './test-fixtures.js';

const runs = new Map<string, Run>();
const gates = new Map<string, () => void>();
const entered: string[] = [];

/** A step body that records entry and settles only when the test opens its gate. */
function gatedStep(step: string) {
  return (runId: string) => {
    entered.push(`${runId}:${step}`);
    return new Promise<{ outputs: Record<string, unknown> }>((resolve) =>
      gates.set(`${runId}:${step}`, () => resolve({ outputs: {} })),
    );
  };
}

const lifecycle = await import('./dispatch-lifecycle-steps.js');
mock.module('./dispatch-lifecycle-steps.js', {
  namedExports: {
    ...lifecycle,
    executePrepareStep: gatedStep(S.PREPARE),
    executeDispatchStep: gatedStep(S.DISPATCH),
  },
});
const post = await import('./post-dispatch-steps.js');
mock.module('./post-dispatch-steps.js', {
  namedExports: { ...post, executeMonitorStep: gatedStep(S.MONITOR) },
});
mock.module('../runners/run-progress.js', {
  namedExports: {
    readRunProgress: async () => ({ kind: 'idle', activeRole: 'primary' }),
    runDecisionWaitingStatus: (run: Run) => run.status,
  },
});
const store = await import('../runs/store.js');
mock.module('../runs/store.js', {
  namedExports: {
    ...store,
    getRun: (id: string) => runs.get(id),
    updateRun: (id: string, patch: Partial<Run>) => Object.assign(runs.get(id)!, patch),
    updateRunStep: (id: string, name: string, patch: Partial<Run['steps'][number]>) =>
      Object.assign(runs.get(id)!.steps.find((step) => step.name === name)!, patch),
  },
});
const { startRun } = await import('./orchestrator.js');

/** A qa run whose earlier steps are done, so the drive loop starts at `from`. */
function runFrom(id: string, from: string): Run {
  const steps = FLOW_STEPS.qa;
  const run = makeRun({
    id,
    flowType: 'qa',
    slotId: null,
    engineState: { generation: 0 },
    steps: steps.map((name, index) => ({
      name,
      status: index < steps.indexOf(from as (typeof steps)[number]) ? 'done' : 'pending',
    })),
  });
  runs.set(id, run);
  return run;
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 2));
  assert.ok(check(), 'condition not reached');
}

function open(key: string): void {
  const resolve = gates.get(key);
  assert.ok(resolve, `${key} never entered`);
  gates.delete(key);
  resolve();
}

test(
  'drain holds new disruptive starts, waits for in-flight dispatch, ignores monitoring',
  { timeout: 5000 },
  async () => {
    const dispatching = runFrom('dispatching', S.DISPATCH);
    const monitoring = runFrom('monitoring', S.MONITOR);
    const drives = [startRun(dispatching.id), startRun(monitoring.id)];
    await until(() => gates.has('dispatching:dispatch') && gates.has('monitoring:monitor'));

    const begun = beginGatewayDrain({ reason: 'canary' });
    assert.equal(begun.draining, true);
    assert.equal(begun.drained, false);
    assert.deepEqual(
      begun.blocking.map((b) => `${b.runId}:${b.step}`),
      ['dispatching:dispatch'],
      'monitoring never blocks a drain',
    );

    const queued = runFrom('queued', S.PREPARE);
    drives.push(startRun(queued.id));
    await until(() => /Held until drain ends/.test(queued.steps[2].detail ?? ''));
    assert.ok(!entered.includes('queued:prepare'), 'prepare must not start while draining');

    open('dispatching:dispatch');
    // The finished dispatch hands its run to monitoring; the drain is now complete.
    await until(() => gates.has('dispatching:monitor'));
    const drained = gatewayDrainStatus();
    assert.equal(drained.drained, true);
    assert.deepEqual(drained.blocking, []);
    assert.ok(!entered.includes('queued:prepare'));

    cancelGatewayDrain();
    await until(() => gates.has('queued:prepare'));
    assert.equal(queued.steps[2].detail, undefined, 'the held notice clears on admission');

    for (const run of [dispatching, monitoring, queued]) updateStatus(run, 'cancelled');
    for (const key of [...gates.keys()]) open(key);
    await Promise.all(drives);
  },
);

test('an expired drain reopens admissions on its own', { timeout: 5000 }, async () => {
  const run = runFrom('expiring', S.PREPARE);
  beginGatewayDrain({ ttlSec: 0.05 });
  const drive = startRun(run.id);
  await until(() => /Held until drain ends/.test(run.steps[2].detail ?? ''));
  assert.ok(!entered.includes('expiring:prepare'));
  await until(() => gates.has('expiring:prepare'));
  assert.equal(gatewayDrainStatus().draining, false);
  updateStatus(run, 'cancelled');
  open('expiring:prepare');
  await drive;
});

test('a run cancelled while held never starts its step', { timeout: 5000 }, async () => {
  const run = runFrom('cancelled-held', S.PREPARE);
  beginGatewayDrain({});
  const drive = startRun(run.id);
  await until(() => /Held until drain ends/.test(run.steps[2].detail ?? ''));
  updateStatus(run, 'cancelled');
  cancelGatewayDrain();
  await drive;
  assert.ok(!entered.includes('cancelled-held:prepare'));
  assert.deepEqual(gatewayDrainStatus().blocking, []);
});

function updateStatus(run: Run, status: Run['status']): void {
  run.status = status;
}
