// Gateway pre-restart drain through the real run-engine drive loop. Only step bodies are
// replaced, by gates the test opens; admission, census and expiry are the production owner.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { FLOW_STEPS, PipelineSteps as S, type Run } from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import {
  beginGatewayDrain,
  beginMachineDrain,
  cancelGatewayDrain,
  cancelMachineDrain,
  gatewayDrainStatus,
  machineDrainBlockers,
} from '../core/gateway-drain.js';

import { makeRun } from './test-fixtures.js';

const runs = new Map<string, Run>();
const gates = new Map<string, () => void>();
const entered: string[] = [];
const watchers = new Set<() => void>();

/** Recheck every pending `until` after an observable change: a step entry or a run write. */
function changed(): void {
  for (const watch of [...watchers]) watch();
}

/** A step body that records entry and settles only when the test opens its gate. */
function gatedStep(step: string) {
  return (runId: string) => {
    entered.push(`${runId}:${step}`);
    return new Promise<{ outputs: Record<string, unknown> }>((resolve) => {
      gates.set(`${runId}:${step}`, () => resolve({ outputs: {} }));
      changed();
    });
  };
}

type DecisionAsk = (
  runId: string,
  reason: string,
  description: string,
  actions: Array<{ id: string; label: string; style: 'primary' | 'secondary' }>,
) => Promise<string>;

// The store mock goes first: the step modules below already import the store.
const store = await import('../runs/store.js');
mock.module('../runs/store.js', {
  namedExports: {
    ...store,
    getRun: (id: string) => runs.get(id),
    updateRun: (id: string, patch: Partial<Run>) => {
      const run = Object.assign(runs.get(id)!, patch);
      changed();
      return run;
    },
    updateRunStep: (id: string, name: string, patch: Partial<Run['steps'][number]>) => {
      const step = Object.assign(runs.get(id)!.steps.find((s) => s.name === name)!, patch);
      changed();
      return step;
    },
  },
});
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
    // An interactive review: the operator's review_complete card, then the follow-up it chose.
    executeReviewStep: async (runId: string, deps: { createEngineDecision: DecisionAsk }) => {
      const action = await deps.createEngineDecision(runId, 'review_complete', 'Review found', [
        { id: 'send_feedback', label: 'Send feedback', style: 'primary' },
        { id: 'skip', label: 'Skip', style: 'secondary' },
      ]);
      return gatedStep(`review-${action}`)(runId);
    },
  },
});
mock.module('../runners/run-progress.js', {
  namedExports: {
    readRunProgress: async () => ({ kind: 'idle', activeRole: 'primary' }),
    runDecisionWaitingStatus: (run: Run) => run.status,
  },
});
const { startRun } = await import('./orchestrator.js');
const { withStepDrainAdmission } = await import('./drain-admission.js');
const { resolveEngineDecision } = await import('./engine-decisions.js');

/** A run whose earlier steps are done, so the drive loop starts at `from`. */
function runFrom(id: string, from: string, flowType: 'qa' | 'fix-bug' = 'qa'): Run {
  const steps: readonly string[] = FLOW_STEPS[flowType];
  const run = makeRun({
    id,
    flowType,
    slotId: null,
    engineState: { generation: 0 },
    steps: steps.map((name, index) => ({
      name,
      status: index < steps.indexOf(from) ? 'done' : 'pending',
    })),
  });
  runs.set(id, run);
  return run;
}

/** Resolves once `check` holds; each test's own timeout bounds the wait. */
function until(check: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const watch = () => {
      if (!check()) return;
      watchers.delete(watch);
      resolve();
    };
    watchers.add(watch);
    watch();
  });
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

test('an expired drain reopens admissions on its own', { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const run = runFrom('expiring', S.PREPARE);
  beginGatewayDrain({ ttlSec: 60 });
  const drive = startRun(run.id);
  await until(() => /Held until drain ends/.test(run.steps[2].detail ?? ''));
  t.mock.timers.tick(59_999);
  assert.equal(gatewayDrainStatus().draining, true);
  assert.ok(!entered.includes('expiring:prepare'));
  t.mock.timers.tick(1);
  assert.equal(gatewayDrainStatus().draining, false);
  await until(() => gates.has('expiring:prepare'));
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

const stepNamed = (run: Run, name: string) => run.steps.find((step) => step.name === name)!;

test(
  'a complete step waits out a drain, then counts toward the next one',
  { timeout: 5000 },
  async () => {
    const run = runFrom('completing', S.COMPLETE);
    beginGatewayDrain({ reason: 'complete' });
    let finish = () => {};
    const working = withStepDrainAdmission(
      run.id,
      S.COMPLETE,
      0,
      () => {},
      'abandoned',
      () =>
        new Promise<string>((resolve) => {
          finish = () => resolve('completed');
          gates.set('completing:complete', finish);
          changed();
        }),
    );
    await until(() => /Held until drain ends/.test(stepNamed(run, S.COMPLETE).detail ?? ''));
    cancelGatewayDrain();
    await until(() => gates.has('completing:complete'));

    const begun = beginGatewayDrain({ reason: 'complete' });
    assert.equal(begun.drained, false, 'slot reset and PR publication finish first');
    assert.deepEqual(
      begun.blocking.map((b) => `${b.runId}:${b.step}`),
      ['completing:complete'],
    );
    open('completing:complete');
    assert.equal(await working, 'completed', 'admitted once the drain ended');
    assert.equal(gatewayDrainStatus().drained, true);
    cancelGatewayDrain();
  },
);

test(
  'an interactive review waiting on its operator card never blocks a drain',
  { timeout: 5000 },
  async () => {
    const run = runFrom('reviewing', S.REVIEW, 'fix-bug');
    const drive = startRun(run.id);
    const card = () =>
      run.decisions.find((d) => d.type === 'engine_review_complete' && !d.resolvedAt);
    await until(() => card() !== undefined);

    const begun = beginGatewayDrain({ reason: 'review card' });
    assert.equal(begun.drained, true, 'an open operator card is restart-safe');
    assert.deepEqual(begun.blocking, []);

    // The operator answers during the drain: the follow-up waits for the drain to end.
    assert.ok(resolveEngineDecision(card()!.id, 'send_feedback'));
    await until(() => /Held until drain ends/.test(stepNamed(run, S.REVIEW).detail ?? ''));
    assert.ok(!entered.includes('reviewing:review-send_feedback'));
    assert.equal(gatewayDrainStatus().drained, true);

    cancelGatewayDrain();
    await until(() => gates.has('reviewing:review-send_feedback'));
    assert.deepEqual(
      gatewayDrainStatus().blocking.map((b) => `${b.runId}:${b.step}`),
      ['reviewing:review'],
      'the resumed review counts in flight again',
    );
    updateStatus(run, 'cancelled');
    open('reviewing:review-send_feedback');
    await drive;
    assert.deepEqual(gatewayDrainStatus().blocking, []);
  },
);

test(
  'a slotless workspace review obeys its machine drain and joins its census',
  { timeout: 5000 },
  async () => {
    const review = runFrom('workspace-review', S.PREPARE);
    review.reviewWorkspaceTarget = { machine: 'mini' };
    beginMachineDrain('mini', { reason: 'deploy' }, undefined);
    const drive = startRun(review.id);
    await until(() => /node mini draining/.test(stepNamed(review, S.PREPARE).detail ?? ''));
    assert.ok(!entered.includes('workspace-review:prepare'));

    cancelMachineDrain('mini');
    await until(() => gates.has('workspace-review:prepare'));
    assert.deepEqual(
      machineDrainBlockers('mini').map((b) => `${b.runId}:${b.step}`),
      ['workspace-review:prepare'],
    );
    updateStatus(review, 'cancelled');
    open('workspace-review:prepare');
    await drive;
    assert.deepEqual(machineDrainBlockers('mini'), []);
  },
);

function updateStatus(run: Run, status: Run['status']): void {
  run.status = status;
}
