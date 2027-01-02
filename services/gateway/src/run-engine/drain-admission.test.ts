// Gateway pre-restart drain through the real run-engine drive loop and the real run store. Only
// step bodies are replaced, by gates the test opens; admission, census and expiry are production.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { FLOW_STEPS, PipelineSteps as S, type Run } from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import {
  beginGatewayDrain,
  beginMachineDrain,
  cancelGatewayDrain,
  cancelMachineDrain,
  gatewayDrainStatus,
  isDisruptiveStep,
  machineDrainBlockers,
  whileSlotReleases,
} from '../core/gateway-drain.js';
import { updateMachineMetrics } from '../fleet/node-health.js';
import { createRun, getRun, updateRun } from '../runs/store.js';

import { deleteTestRunIfPresent } from './test-fixtures.js';

const gates = new Map<string, () => void>();
const entered: string[] = [];

/** A step body that records entry and settles only when the test opens its gate. */
function gatedStep(step: string) {
  return (runId: string) => {
    entered.push(`${runId}:${step}`);
    return new Promise<{ outputs: Record<string, unknown> }>((resolve) => {
      gates.set(`${runId}:${step}`, () => resolve({ outputs: {} }));
    });
  };
}

/** The operator card a step opens through the real `createEngineDecision`, then its follow-up. */
function cardThenGated(step: string, reason: string, action: string) {
  return async (runId: string) => {
    const { createEngineDecision } = await import('./engine-decisions.js');
    const chosen = await createEngineDecision(runId, reason, 'Operator decision', [
      { id: action, label: action, style: 'primary' },
      { id: 'skip', label: 'Skip', style: 'secondary' },
    ]);
    return gatedStep(`${step}-${chosen}`)(runId);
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
  namedExports: {
    ...post,
    executeMonitorStep: gatedStep(S.MONITOR),
    // Interactive review: review_complete, then the feedback round it chose.
    executeReviewStep: cardThenGated(S.REVIEW, 'review_complete', 'send_feedback'),
    // Publication gate: the human_gate card, then the review its Request Review launches.
    executeHumanGateStep: cardThenGated(S.HUMAN_GATE, 'human_gate', 'request-review'),
  },
});
mock.module('../runners/run-progress.js', {
  namedExports: {
    readRunProgress: async () => ({ kind: 'idle', activeRole: 'primary' }),
    runDecisionWaitingStatus: (run: Run) => run.status,
    decisionWaitingStatus: (run: Run) => run.status,
  },
});
const { startRun } = await import('./orchestrator.js');
const { resolveEngineDecision } = await import('./engine-decisions.js');

/** A fix-bug run in the real store whose earlier steps are done, so its drive starts at `from`. */
function runFrom(t: { after(fn: () => void): void }, from: string): Run {
  const steps: readonly string[] = FLOW_STEPS['fix-bug'];
  const run = createRun({
    project: 'drain-admission-fixture',
    flowType: 'fix-bug',
    mode: 'interactive',
    ticketOrPr: 'DRAIN-ADMISSION',
  });
  t.after(() => deleteTestRunIfPresent(run.id));
  return updateRun(run.id, {
    steps: run.steps.map((step) => ({
      ...step,
      status: steps.indexOf(step.name) < steps.indexOf(from) ? 'done' : 'pending',
    })),
  });
}

/** Resolves once `check` holds; each test's own timeout bounds the wait. */
async function until(check: () => boolean): Promise<void> {
  while (!check()) await nextTurn();
}

const detail = (run: Run, step: string) =>
  getRun(run.id)?.steps.find((s) => s.name === step)?.detail ?? '';
const held = (run: Run, step: string) =>
  until(() => /Held until drain ends/.test(detail(run, step)));
const census = () => gatewayDrainStatus().blocking.map((b) => `${b.runId}:${b.step}`);

function open(key: string): void {
  const resolve = gates.get(key);
  assert.ok(resolve, `${key} never entered`);
  gates.delete(key);
  resolve();
}

/** Cancel the runs, then let every open gate settle so each drive loop ends. */
async function finish(runs: Run[], drives: Array<Promise<unknown>>): Promise<void> {
  for (const run of runs) updateRun(run.id, { status: 'cancelled' });
  for (const key of [...gates.keys()]) if (runs.some((r) => key.startsWith(r.id))) open(key);
  await Promise.all(drives);
}

test('every step that can change a slot, a PR or a publication is disruptive', () => {
  for (const step of [S.PREPARE, S.DISPATCH, S.REVIEW, S.COMPLETE, S.FINALIZE, S.HUMAN_GATE])
    assert.equal(isDisruptiveStep(step), true, step);
  for (const step of [S.FIND_SLOT, S.MONITOR, S.CI_WATCH])
    assert.equal(isDisruptiveStep(step), false);
});

test(
  'drain holds new disruptive starts, waits for in-flight dispatch, ignores monitoring',
  { timeout: 5000 },
  async (t) => {
    const dispatching = runFrom(t, S.DISPATCH);
    const monitoring = runFrom(t, S.MONITOR);
    const drives = [startRun(dispatching.id), startRun(monitoring.id)];
    await until(
      () => gates.has(`${dispatching.id}:dispatch`) && gates.has(`${monitoring.id}:monitor`),
    );

    const begun = beginGatewayDrain({ reason: 'canary' });
    assert.equal(begun.drained, false);
    assert.deepEqual(census(), [`${dispatching.id}:dispatch`], 'monitoring never blocks a drain');

    const queued = runFrom(t, S.PREPARE);
    drives.push(startRun(queued.id));
    await held(queued, S.PREPARE);
    assert.ok(!entered.includes(`${queued.id}:prepare`), 'prepare must not start while draining');

    open(`${dispatching.id}:dispatch`);
    // The finished dispatch hands its run to monitoring; the drain is now complete.
    await until(() => gates.has(`${dispatching.id}:monitor`));
    assert.equal(gatewayDrainStatus().drained, true);

    cancelGatewayDrain();
    await until(() => gates.has(`${queued.id}:prepare`));
    assert.equal(detail(queued, S.PREPARE), '', 'the held notice clears on admission');
    await finish([dispatching, monitoring, queued], drives);
  },
);

test('an expired drain reopens admissions on its own', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const run = runFrom(t, S.PREPARE);
  beginGatewayDrain({ ttlSec: 60 });
  const drive = startRun(run.id);
  await held(run, S.PREPARE);
  t.mock.timers.tick(59_999);
  assert.equal(gatewayDrainStatus().draining, true);
  t.mock.timers.tick(1);
  assert.equal(gatewayDrainStatus().draining, false);
  await until(() => gates.has(`${run.id}:prepare`));
  await finish([run], [drive]);
});

for (const [step, reason, action] of [
  [S.REVIEW, 'review_complete', 'send_feedback'],
  [S.HUMAN_GATE, 'human_gate', 'request-review'],
] as const)
  test(
    `a ${step} card waiting on its operator never blocks a drain; its ${action} waits one out`,
    { timeout: 5000 },
    async (t) => {
      const run = runFrom(t, step);
      const drive = startRun(run.id);
      const card = () => getRun(run.id)?.decisions.find((d) => d.type === `engine_${reason}`);
      await until(() => card() !== undefined);

      const begun = beginGatewayDrain({ reason: `${step} card` });
      assert.equal(begun.drained, true, 'an open operator card is restart-safe');
      assert.deepEqual(begun.blocking, []);

      // The operator answers during the drain: the work it chose waits for the drain to end.
      assert.ok(resolveEngineDecision(card()!.id, action));
      await held(run, step);
      assert.ok(!entered.includes(`${run.id}:${step}-${action}`));
      assert.equal(gatewayDrainStatus().drained, true);

      cancelGatewayDrain();
      await until(() => gates.has(`${run.id}:${step}-${action}`));
      // The launched work counts in flight until it settles.
      assert.deepEqual(census(), [`${run.id}:${step}`]);
      assert.equal(beginGatewayDrain({}).drained, false);
      cancelGatewayDrain();
      await finish([run], [drive]);
      assert.deepEqual(census(), []);
    },
  );

test(
  'a restart waits for the slot releases of runs that already ended',
  { timeout: 5000 },
  async (t) => {
    const hold = beginGatewayDrain({ reason: 'deploy', ttlSec: 60 });
    t.after(() => cancelGatewayDrain(hold.holdId));
    let finish = () => {};
    const released = new Promise<void>((resolve) => (finish = resolve));
    // The run's teardown wraps its own slot release: one wait, and a drain never holds it.
    const ended = whileSlotReleases('ended-run', 'no-such-slot', () =>
      whileSlotReleases('ended-run', 'no-such-slot', () => released),
    );
    assert.deepEqual(census(), ['ended-run:slot-release']);
    assert.equal(gatewayDrainStatus().drained, false);
    finish();
    await ended;
    assert.equal(gatewayDrainStatus().drained, true);
    await assert.rejects(
      whileSlotReleases('ended-run', 'no-such-slot', () => Promise.reject(new Error('node lost'))),
      /node lost/,
    );
    assert.equal(gatewayDrainStatus().drained, true);
  },
);

test('a run cancelled before its card settles is never held', { timeout: 5000 }, async (t) => {
  const run = runFrom(t, S.REVIEW);
  const drive = startRun(run.id);
  const card = () => getRun(run.id)?.decisions.find((d) => d.type === 'engine_review_complete');
  await until(() => card() !== undefined);
  beginGatewayDrain({});
  t.after(() => cancelGatewayDrain());
  updateRun(run.id, { status: 'cancelled' });
  assert.ok(resolveEngineDecision(card()!.id, 'send_feedback'));
  // The card returns `abort` to its step at once, while the drain is still on.
  await until(() => gates.has(`${run.id}:${S.REVIEW}-abort`));
  assert.equal(gatewayDrainStatus().draining, true);
  assert.doesNotMatch(detail(run, S.REVIEW), /Held until drain ends/);
  await finish([run], [drive]);
});

test(
  'a slotless workspace review obeys its machine drain and joins its census',
  { timeout: 5000 },
  async (t) => {
    const review = runFrom(t, S.PREPARE);
    updateRun(review.id, { reviewWorkspaceTarget: { machine: 'mini' } });
    beginMachineDrain('mini', { reason: 'deploy' }, undefined);
    const drive = startRun(review.id);
    await until(() => /node mini draining/.test(detail(review, S.PREPARE)));

    cancelMachineDrain('mini');
    await until(() => gates.has(`${review.id}:prepare`));
    assert.deepEqual(
      machineDrainBlockers('mini').map((b) => `${b.runId}:${b.step}`),
      [`${review.id}:prepare`],
    );
    await finish([review], [drive]);
    assert.deepEqual(machineDrainBlockers('mini'), []);
  },
);

test(
  'a host that loses its network during a drain holds the launch after the drain ends',
  { timeout: 5000 },
  async (t) => {
    const report = (status: 'ok' | 'down') =>
      updateMachineMetrics('drain-net', {
        ...{ cpuPercent: 5, memoryPercent: 5, memoryUsedGb: 1, memoryTotalGb: 16, diskPercent: 5 },
        ...{ loadAvg1: 0, loadAvg5: 0, collectedAt: new Date().toISOString() },
        egress: {
          status,
          checkedAt: new Date().toISOString(),
          targets: [{ target: 'a:443', ok: status === 'ok' }],
        },
      });
    const run = runFrom(t, S.DISPATCH);
    updateRun(run.id, { reviewWorkspaceTarget: { machine: 'drain-net' } });
    report('ok');
    beginMachineDrain('drain-net', { reason: 'deploy' }, undefined);
    const drive = startRun(run.id);
    await until(() => /node drain-net draining/.test(detail(run, S.DISPATCH)));

    report('down');
    cancelMachineDrain('drain-net');
    await until(() => /Held until the network recovers/.test(detail(run, S.DISPATCH)));
    assert.equal(gates.has(`${run.id}:dispatch`), false);
    assert.deepEqual(machineDrainBlockers('drain-net'), [], 'the hold is outside the census');

    report('ok');
    // The end of any drain wakes the hold before its next poll.
    beginGatewayDrain({ reason: 'wake' });
    cancelGatewayDrain();
    await until(() => gates.has(`${run.id}:dispatch`));
    await finish([run], [drive]);
  },
);
