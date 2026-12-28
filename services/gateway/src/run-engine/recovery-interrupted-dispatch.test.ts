// F331: a restart mid-DISPATCH adopts a worker holding its task instead of relaunching it.
import assert from 'node:assert/strict';
import test from 'node:test';

import { Events, type Run, type RunStep } from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import { retainedMaintenanceStepOutputs } from './branch-maintenance.js';
import { recoverActiveRuns } from './recovery.js';
import {
  assertAdopted,
  assertHeldOnCard,
  dispatchingRun,
  dispatchStep,
  OLDER_ATTEMPT_AT,
  openCard,
  PROMPT_SENT_AT,
  restartAt,
  type RunEngineFlags,
  stepStatus,
  unexpected,
} from './recovery-restart.test-support.js';
import { WORKER_LEFT_RUNNING_DECISION } from './worker-left-running.js';

test('restart adoption keeps the effort stored with the delivery marker', async () => {
  const run = dispatchingRun('claude', PROMPT_SENT_AT, { verifiedAt: PROMPT_SENT_AT });
  run.agentContexts![0].effort = 'high';
  const { restart, deps } = restartAt(run);

  await recoverActiveRuns(deps);

  assertAdopted(restart, 'claude effort');
  assert.equal(restart.run.agentContexts?.[0]?.effort, 'high');
});

test('restart adopts a live worker whose launch carried its prompt and resumes at MONITOR', async () => {
  for (const runner of ['scripted', 'pi', 'opencode']) {
    const { restart, deps } = restartAt(dispatchingRun(runner, PROMPT_SENT_AT));

    await recoverActiveRuns(deps);

    assertAdopted(restart, runner);
    assert.deepEqual(restart.slotWrites, [
      { lifecycle: 'busy', phase: 'working', agent: 'working' },
    ]);
  }
});

test('delivery, then a fleet refresh, then a restart: the verified record still adopts', async () => {
  // The refresh rewrote the slot's agent to idle while the run stayed dispatching.
  const run = dispatchingRun('claude', PROMPT_SENT_AT, { verifiedAt: PROMPT_SENT_AT });
  const { restart, deps } = restartAt(run, { slotAgent: 'idle' });

  await recoverActiveRuns(deps);

  assertAdopted(restart);
});

test('a run adopted from the card restarts with its engine', async () => {
  const held = dispatchingRun('claude', PROMPT_SENT_AT);
  const adopted: Run = {
    ...held,
    status: 'monitoring',
    steps: held.steps.map((step) =>
      step.name === 'dispatch'
        ? {
            ...step,
            status: 'done',
            outputs: { promptDeliveryUncertain: false, acknowledgement: 'task-signal' },
          }
        : step.name === 'monitor'
          ? { ...step, status: 'running' }
          : step,
    ),
  };
  const { restart, deps } = restartAt(adopted);

  await recoverActiveRuns(deps);

  assert.deepEqual(restart.started, [adopted.id]);
});

test('a verified record from an earlier attempt does not adopt this attempt', async () => {
  // Attempt 1 verified, a later error sent it to the card, and its Replay step keeps the outputs.
  const earlier = new Date(Date.parse(PROMPT_SENT_AT) - 1_000).toISOString();
  const run = dispatchingRun('claude', PROMPT_SENT_AT, { verifiedAt: earlier });
  const { restart, deps } = restartAt(run, { slotAgent: 'idle' });

  await recoverActiveRuns(deps);

  assert.equal(openCard(restart.run)?.type, WORKER_LEFT_RUNNING_DECISION);
});

test('a warm claim on the slot proves nothing once its handoff fell back to a cold dispatch', async () => {
  const flags: RunEngineFlags = { warmSessionReuse: true, warmHandoffSucceeded: false };
  const unsent = restartAt(dispatchingRun('claude', undefined, { flags }), {
    slotAgent: 'working',
  });
  await recoverActiveRuns(unsent.deps);
  assert.equal(stepStatus(unsent.restart.run, 'dispatch'), 'running');
  assert.deepEqual(unsent.restart.started, [unsent.restart.run.id]);

  const sent = restartAt(dispatchingRun('claude', PROMPT_SENT_AT, { flags }), {
    slotAgent: 'working',
  });
  await recoverActiveRuns(sent.deps);
  assertHeldOnCard(sent.restart);
});

test('a slot reading working proves nothing for a plain dispatch either', async () => {
  const { restart, deps } = restartAt(dispatchingRun('claude', PROMPT_SENT_AT), {
    slotAgent: 'working',
  });

  await recoverActiveRuns(deps);

  assertHeldOnCard(restart);
});

test('warm handoffs and branch nudges keep the claim as their record', async () => {
  const cases: RunEngineFlags[] = [{ warmSessionReuse: true }, { nudgeReuse: true }];
  for (const flags of cases) {
    const { restart, deps } = restartAt(dispatchingRun('claude', undefined, { flags }), {
      slotAgent: 'working',
    });
    // Recorded before the claim, so the record the restart read has it.
    restart.run.agentContexts![0]!.workerLaunchRunIds = ['run-parent'];

    await recoverActiveRuns(deps);

    assertAdopted(restart, JSON.stringify(flags));
    assert.deepEqual(restart.run.agentContexts?.[0]?.workerLaunchRunIds, ['run-parent']);
  }
});

test('restart blocks on the worker-left-running card a delivery it cannot establish', async () => {
  const cases = [
    { label: 'keys sent, no acknowledgement', runner: 'claude' },
    { label: 'launch blockers unresolved', runner: 'cursor' },
  ];
  for (const { label, runner } of cases) {
    const { restart, deps } = restartAt(dispatchingRun(runner, PROMPT_SENT_AT));

    await recoverActiveRuns(deps);

    assertHeldOnCard(restart, label);
    assert.equal(dispatchStep(restart.run)?.outputs?.promptDeliveryUncertain, true, label);
    assert.equal(restart.run.metrics.outcome, undefined, label);
  }
});

test('the card outlives another restart and is presented again', async () => {
  const { restart, deps } = restartAt(dispatchingRun('claude', PROMPT_SENT_AT));
  await recoverActiveRuns(deps);
  const card = openCard(restart.run);
  restart.broadcasts.length = 0;

  await recoverActiveRuns(deps);

  assert.equal(openCard(restart.run)?.id, card?.id);
  assert.deepEqual(restart.broadcasts, [Events.RUN_DECISION_NEW]);
  assertHeldOnCard(restart);
});

test('a re-entered or replayed DISPATCH keeps neither the hold marker nor the verified record', () => {
  assert.equal(
    retainedMaintenanceStepOutputs('dispatch', {
      promptDeliveryUncertain: true,
      promptDeliveryVerifiedAt: PROMPT_SENT_AT,
    }),
    undefined,
  );
});

test("restart adopts a worker the runner's own evidence shows took the prompt", async () => {
  const cases = [
    { label: 'live, hook digest matched', workerAlive: true },
    { label: 'exited, signal in the task file', workerAlive: false },
  ];
  for (const { label, workerAlive } of cases) {
    const { restart, deps } = restartAt(dispatchingRun('claude', PROMPT_SENT_AT), {
      workerAlive,
      promptAccepted: true,
    });

    await recoverActiveRuns(deps);

    assertAdopted(restart, label);
  }
});

test('a handoff probe that throws reads as uncertain, not as a dead worker', async () => {
  const { restart, deps } = restartAt(dispatchingRun('claude', PROMPT_SENT_AT), {
    workerAlive: false,
  });
  deps.dispatchPromptAccepted = async () => {
    throw new Error('probe failed');
  };

  await recoverActiveRuns(deps);

  assertHeldOnCard(restart);
});

test('a reconciliation error holds on the card with the error as its reason', async () => {
  const reconcile = async () => {
    throw new Error('No node connected for machine ri-node after 15000ms');
  };

  const held = restartAt(dispatchingRun('scripted', PROMPT_SENT_AT), { reconcile });
  let probes = 0;
  held.deps.dispatchPromptAccepted = async () => {
    probes += 1;
    return false;
  };
  await recoverActiveRuns(held.deps);
  assertHeldOnCard(held.restart);
  assert.equal(probes, 0, 'the node reconciliation could not reach is not probed again');
  assert.match(held.restart.run.error ?? '', /could not be checked: No node connected/);
  // Replay from this card can still adopt a signal the worker writes meanwhile.
  assert.equal(dispatchStep(held.restart.run)?.outputs?.promptDeliveryUncertain, true);

  const verified = dispatchingRun('claude', PROMPT_SENT_AT, { verifiedAt: PROMPT_SENT_AT });
  const adopted = restartAt(verified, { reconcile });
  await recoverActiveRuns(adopted.deps);
  assertAdopted(adopted.restart);
  assert.equal(adopted.restart.run.agentContexts?.[0]?.status, 'working');

  const unsent = restartAt(dispatchingRun('claude'), { reconcile });
  await recoverActiveRuns(unsent.deps);
  assert.equal(stepStatus(unsent.restart.run, 'dispatch'), 'running');
  assert.deepEqual(unsent.restart.started, [unsent.restart.run.id]);
});

test('only a read that found the runner gone re-runs: an unknown one reaches the card', async () => {
  // Real reconciliation leaves a worker it could not read `launching`, and marks one it read as
  // gone `blocked` (runtime-recovery-binding.test.ts pins which reads are which).
  const unknown = restartAt(dispatchingRun('scripted', PROMPT_SENT_AT), {
    reconcile: async () => {},
  });
  await recoverActiveRuns(unknown.deps);
  assertHeldOnCard(unknown.restart);

  const gone = restartAt(dispatchingRun('scripted', PROMPT_SENT_AT), { workerAlive: false });
  await recoverActiveRuns(gone.deps);
  assert.equal(stepStatus(gone.restart.run, 'dispatch'), 'running');
  assert.deepEqual(gone.restart.started, [gone.restart.run.id]);

  const signalled = restartAt(dispatchingRun('scripted', PROMPT_SENT_AT), {
    workerAlive: false,
    promptAccepted: true,
  });
  await recoverActiveRuns(signalled.deps);
  assertAdopted(signalled.restart, 'a terminal signal wins over the re-run');
});

/** Several runs on their own slots, some on nodes the test keeps away until it says otherwise. */
function restartAcrossNodes(runs: Run[], nodeOfSlot: Record<string, string>) {
  const byId = (runId: string) => runs.find((run) => run.id === runId)!;
  const waits = new Map<
    string,
    { calls: number; arrive: () => void; expire: (error: Error) => void; settled: Promise<void> }
  >();
  const started: string[] = [];
  const reconciled: string[] = [];
  const { deps } = restartAt(runs[0]!);
  deps.listRuns = () => ({ runs });
  deps.getRun = byId;
  deps.loadFleetStatus = async () => ({
    slots: runs.map((run) => ({ slot: run.slotId!, lifecycle: 'busy', agent: 'idle' })),
  });
  deps.updateRun = (runId: string, fields: Partial<Run>) => {
    Object.assign(byId(runId), fields);
  };
  deps.updateRunStep = (runId: string, name: string, fields: Partial<RunStep>) => {
    Object.assign(byId(runId).steps.find((step) => step.name === name)!, fields);
  };
  deps.updateSlotStatusIf = async () => true;
  deps.startRun = async (runId: string) => {
    started.push(runId);
  };
  deps.reconcileRunAgentRuntime = async (run) => {
    reconciled.push(run.id);
    for (const context of run.agentContexts ?? []) context.status = 'working';
  };
  deps.absentExecutionNode = async (slotId) => nodeOfSlot[slotId] ?? null;
  deps.waitForExecutionNode = (machine) => {
    let arrive = () => {};
    let expire = (_error: Error) => {};
    const settled = new Promise<void>((resolve, reject) => {
      arrive = resolve;
      expire = reject;
    });
    const seen = waits.get(machine);
    waits.set(machine, { calls: (seen?.calls ?? 0) + 1, arrive, expire, settled });
    return settled;
  };
  return { deps, waits, started, reconciled };
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
}

function runOnSlot(id: string, slotId: string, promptSentAt?: string): Run {
  return { ...dispatchingRun('scripted', promptSentAt), id, slotId };
}

test('an absent node delays no healthy run, and its runs share one wait', async () => {
  const away1 = runOnSlot('away-1', 'away-slot-1', PROMPT_SENT_AT);
  const away2 = runOnSlot('away-2', 'away-slot-2', PROMPT_SENT_AT);
  const healthyDispatch = runOnSlot('healthy-dispatch', 'healthy-slot-1', PROMPT_SENT_AT);
  const healthyMonitor: Run = {
    ...runOnSlot('healthy-monitor', 'healthy-slot-2'),
    status: 'monitoring',
  };
  const { deps, waits, started } = restartAcrossNodes(
    [away1, away2, healthyDispatch, healthyMonitor],
    { 'away-slot-1': 'away-node', 'away-slot-2': 'away-node' },
  );

  const recovered = recoverActiveRuns(deps);
  await until(() => started.length >= 2 && waits.size > 0);

  assert.deepEqual(started, ['healthy-dispatch', 'healthy-monitor']);
  assert.equal(waits.get('away-node')?.calls, 1);
  assert.equal(away1.status, 'dispatching', 'nothing is decided before the node has its chance');
  waits.get('away-node')!.arrive();
  await recovered;

  assert.deepEqual(started, ['healthy-dispatch', 'healthy-monitor', 'away-1', 'away-2']);
  assert.equal(away1.status, 'monitoring');
  assert.equal(away2.status, 'monitoring');
});

test('one absent node waits on no other, and running out of wait reaches the card', async () => {
  const lost = runOnSlot('lost', 'lost-slot', PROMPT_SENT_AT);
  const back = runOnSlot('back', 'back-slot', PROMPT_SENT_AT);
  const { deps, waits, started, reconciled } = restartAcrossNodes([lost, back], {
    'lost-slot': 'lost-node',
    'back-slot': 'back-node',
  });

  const recovered = recoverActiveRuns(deps);
  await until(() => waits.size === 2);
  waits.get('back-node')!.arrive();
  await until(() => started.length > 0);
  assert.deepEqual(started, ['back']);
  assert.equal(lost.status, 'dispatching');

  waits.get('lost-node')!.expire(new Error('No node connected for machine lost-node'));
  await recovered;
  assert.equal(lost.status, 'blocked');
  assert.match(lost.error ?? '', /could not be checked: No node connected for machine lost-node/);
  assert.deepEqual(reconciled, ['back'], 'no second wait on a node that just ran out');
});

test('a cancel during the node wait stands', async () => {
  const cancelled = runOnSlot('cancelled', 'away-slot', PROMPT_SENT_AT);
  const { deps, waits, started } = restartAcrossNodes([cancelled], { 'away-slot': 'away-node' });
  // A cancelled run's slot goes back through the orphan sweep.
  deps.resetSlotIf = async () => false;

  const recovered = recoverActiveRuns(deps);
  await until(() => waits.size === 1);
  cancelled.status = 'cancelled';
  waits.get('away-node')!.arrive();
  await recovered;

  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.decisions.length, 0);
  assert.deepEqual(started, []);
});

/** A run whose REVIEW waits on its worker's fix. */
function fixingRun(id: string, slotId: string, fields: Partial<Run> = {}): Run {
  const run = runOnSlot(id, slotId, PROMPT_SENT_AT);
  const reviewAt = run.steps.findIndex((step) => step.name === 'review');
  return {
    ...run,
    status: 'fixing',
    steps: run.steps.map((step, index) => ({
      ...step,
      status: index < reviewAt ? 'done' : index === reviewAt ? 'running' : 'pending',
    })),
    ...fields,
  };
}

test('a review-fix wait on an absent node resumes once it connects, on every transport', async () => {
  const runs = [
    fixingRun('fixing', 'away-slot-1'),
    fixingRun('reconciling', 'away-slot-2', { status: 'reconciling' }),
    fixingRun('native', 'away-slot-3', { transport: 'native' }),
    fixingRun('present', 'healthy-slot'),
  ];
  const { deps, waits, started } = restartAcrossNodes(runs, {
    'away-slot-1': 'away-node',
    'away-slot-2': 'away-node',
    'away-slot-3': 'away-node',
  });

  const recovered = recoverActiveRuns(deps);
  await until(() => started.length > 0 && waits.size > 0);
  assert.deepEqual(started, ['present'], 'REVIEW is not re-entered without its node');
  assert.equal(waits.get('away-node')?.calls, 1);
  waits.get('away-node')!.arrive();
  await recovered;
  assert.deepEqual(started, ['present', 'fixing', 'reconciling', 'native']);
});

test('a fix run cancelled, paused or replayed during the node wait is left alone', async () => {
  const cancelled = fixingRun('cancelled', 'away-slot-1');
  const paused = fixingRun('paused', 'away-slot-2');
  const replayed = fixingRun('replayed', 'away-slot-3');
  const { deps, waits, started } = restartAcrossNodes([cancelled, paused, replayed], {
    'away-slot-1': 'away-node',
    'away-slot-2': 'away-node',
    'away-slot-3': 'away-node',
  });
  deps.resetSlotIf = async () => false;

  const recovered = recoverActiveRuns(deps);
  await until(() => waits.size === 1);
  cancelled.status = 'cancelled';
  paused.status = 'paused';
  replayed.engineState = { ...replayed.engineState, generation: 1 };
  waits.get('away-node')!.arrive();
  await recovered;
  assert.deepEqual(started, []);
});

test('a fix run whose node never returns re-enters REVIEW, which reports it', async () => {
  const { deps, waits, started } = restartAcrossNodes([fixingRun('fixing', 'away-slot')], {
    'away-slot': 'away-node',
  });
  const recovered = recoverActiveRuns(deps);
  await until(() => waits.size === 1);
  assert.deepEqual(started, []);
  waits.get('away-node')!.expire(new Error('No node connected for machine away-node'));
  await recovered;
  assert.deepEqual(started, ['fixing']);
});

test('a run with no interrupted delivery never asks after its node', async () => {
  const unsent = restartAt(dispatchingRun('scripted'));
  unsent.deps.absentExecutionNode = unexpected;
  await recoverActiveRuns(unsent.deps);
  assert.deepEqual(unsent.restart.started, [unsent.restart.run.id]);
});

test('adoption restores the session binding a completed DISPATCH would have verified', async () => {
  const run = dispatchingRun('claude', PROMPT_SENT_AT, { verifiedAt: PROMPT_SENT_AT });
  const { restart, deps } = restartAt(run, {
    reconcile: async (current) => {
      Object.assign(current.agentContexts![0]!, {
        status: 'working',
        runnerSessionId: 'session-1',
        runnerSessionPath: '/sessions/session-1.jsonl',
      });
    },
  });

  await recoverActiveRuns(deps);

  assertAdopted(restart);
  const worker = restart.run.agentContexts?.[0];
  assert.equal(worker?.runnerSessionId, 'session-1');
  assert.ok(worker?.runnerSessionCapturedAt, 'REVIEW provenance needs the capture time');
});

test('a slot that no longer records the run is not adopted into', async () => {
  const run = dispatchingRun('claude', PROMPT_SENT_AT, { verifiedAt: PROMPT_SENT_AT });
  const { restart, deps } = restartAt(run, { slotOwned: false });

  await recoverActiveRuns(deps);

  assertHeldOnCard(restart);
  assert.match(restart.run.error ?? '', /no longer records this run/);
});

test('restart re-runs a dispatch whose attempt never sent a prompt or whose runner is gone', async () => {
  const cases = [
    { label: 'no worker launched', run: dispatchingRun('scripted'), workerAlive: false },
    { label: 'in the readiness wait', run: dispatchingRun('claude'), workerAlive: true },
    {
      label: 'marker from an older attempt',
      run: dispatchingRun('scripted', OLDER_ATTEMPT_AT),
      workerAlive: true,
    },
    {
      label: 'launch sent, no runner and no signal',
      run: dispatchingRun('scripted', PROMPT_SENT_AT),
      workerAlive: false,
    },
  ];
  for (const { label, run, workerAlive } of cases) {
    const { restart, deps } = restartAt(run, { workerAlive });

    await recoverActiveRuns(deps);

    assert.equal(stepStatus(run, 'dispatch'), 'running', label);
    assert.equal(run.status, 'dispatching', label);
    assert.deepEqual(restart.started, [run.id], label);
    assert.deepEqual(restart.slotWrites, [], label);
  }
});
