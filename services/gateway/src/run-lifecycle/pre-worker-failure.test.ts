import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { makeRun } from '../run-engine/test-fixtures.js';
import { createRun, getRun, updateRun } from '../runs/store.js';
import { runRecordPath } from '../runs/store/paths.js';

import {
  BEFORE_WORKER_LAUNCH,
  failedBeforeWorkerLaunch,
  FIRST_WORKER_LAUNCH,
  trackLaunchPhase,
  WORKER_LAUNCH,
  workerMayHaveStarted,
} from './pre-worker-failure.js';

test('only known pre-launch failures relinquish the prepared checkout', () => {
  for (const name of ['find-slot', 'write-task', 'prepare', 'dispatch']) {
    const run = makeRun({
      status: 'failed',
      steps: [{ name, status: 'failed', outputs: { failedPhase: BEFORE_WORKER_LAUNCH } }],
    });
    assert.equal(failedBeforeWorkerLaunch(run), true, name);
    run.agentContexts = [
      {
        id: 'dev',
        role: 'dev',
        label: 'Dev',
        status: 'failed',
        slotId: run.slotId,
        runId: run.id,
        startedAt: run.createdAt,
      },
    ];
    assert.equal(workerMayHaveStarted(run), true);
    if (name === 'dispatch') run.steps[0]!.outputs = { failedPhase: WORKER_LAUNCH };
    assert.equal(failedBeforeWorkerLaunch(run), false, 'a prior worker keeps replay retention');
  }
  for (const failedPhase of [undefined, WORKER_LAUNCH]) {
    const run = makeRun({
      status: 'failed',
      steps: [{ name: 'dispatch', status: 'failed', outputs: { failedPhase } }],
    });
    assert.equal(failedBeforeWorkerLaunch(run), false, 'unknown or attempted launch is retained');
  }
});

test('creating the current launching context is not a worker launch', () => {
  const run = makeRun({
    status: 'failed',
    steps: [
      {
        name: 'dispatch',
        status: 'failed',
        startedAt: '2026-11-15T07:00:00Z',
        outputs: { failedPhase: BEFORE_WORKER_LAUNCH },
      },
    ],
  });
  run.agentContexts = [
    {
      id: 'dev',
      role: 'dev',
      label: 'Dev',
      slotId: run.slotId,
      runId: run.id,
      status: 'failed',
      startedAt: '2026-11-15T07:00:01Z',
    },
  ];
  assert.equal(failedBeforeWorkerLaunch(run), true);
  run.steps[0]!.outputs = { failedPhase: WORKER_LAUNCH };
  assert.equal(
    failedBeforeWorkerLaunch(run),
    false,
    'uncertain prompt delivery retains the checkout',
  );
});

test('native restart history survives cleared live session and metrics fields', () => {
  const run = makeRun({
    transport: 'native',
    status: 'failed',
    steps: [{ name: 'prepare', status: 'failed' }],
  });
  // The shape retained by restartNativeWorkerContexts after its confirmed stop.
  run.agentContexts = [
    {
      id: 'dev',
      role: 'dev',
      label: 'Dev',
      status: 'idle',
      slotId: run.slotId,
      runId: run.id,
      nativeSession: undefined,
      startedAt: undefined,
      promptDeliveryStartedAt: undefined,
      runnerSessionId: null,
      runnerSessionPath: null,
      nativeSessionHistory: [
        {
          sessionId: 'prior-session',
          executionNodeId: 'fixture',
          ownerPrincipalId: 'owner',
          leaseId: 'prior-lease',
          commandId: 'prior-command',
          releasedAt: run.createdAt,
        },
      ],
    },
  ];
  assert.equal(workerMayHaveStarted(run), true);
  assert.equal(failedBeforeWorkerLaunch(run), false);
});

test('a capsule trial whose first worker never got its prompt relinquishes the checkout', () => {
  const trial = (blind: object = {}, context: object = {}) => {
    const run = makeRun({
      status: 'failed',
      steps: [
        { name: 'dispatch', status: 'failed', outputs: { failedPhase: FIRST_WORKER_LAUNCH } },
      ],
    });
    run.agentContexts = [
      {
        id: 'dev',
        role: 'dev',
        label: 'Dev',
        status: 'failed',
        slotId: run.slotId,
        runId: run.id,
        ...context,
      },
    ];
    run.engineState = {
      evalExperiment: {
        experimentId: 'experiment',
        experimentKey: 'key',
        experimentManifestPath: '/manifest.json',
        packagePath: '/package.json',
        candidateStrategyFingerprint: 'fingerprint',
        trialId: 'trial',
        blind: {
          version: 1,
          baseSha: 'a'.repeat(40),
          problemDigest: 'problem',
          referenceCommits: [],
          referencePatchId: 'reference',
          forbiddenInputs: [],
          ...blind,
        },
      },
    };
    return run;
  };
  assert.equal(failedBeforeWorkerLaunch(trial()), true);
  const started = { promptDeliveryStartedAt: '2026-11-15T07:00:01Z' };
  assert.equal(failedBeforeWorkerLaunch(trial({}, started)), false, 'prompted');
  const reservation = {
    sessionId: 'session',
    executionNodeId: 'fixture',
    ownerPrincipalId: 'owner',
    leaseId: 'lease',
    commandId: 'command',
  };
  const native = (fields: object) => trial({}, { nativeSession: { ...reservation, ...fields } });
  const at = '2026-11-15T07:00:01Z';
  assert.equal(failedBeforeWorkerLaunch(native({})), true, 'no native host was asked');
  const refused = native({ launchRequestedAt: at });
  assert.equal(failedBeforeWorkerLaunch(refused), true, 'the host refused the start');
  refused.agentContexts![0]!.promptDeliveryStartedAt = at;
  assert.equal(failedBeforeWorkerLaunch(refused), false, 'the prompt may have arrived');
  for (const used of [
    { acceptedAt: at },
    { recovery: { fromGeneration: 'g', commandId: 'c' } },
    { handoffFrom: { runId: 'r', contextId: 'c', leaseId: 'l' } },
  ])
    assert.equal(failedBeforeWorkerLaunch(native(used)), false, Object.keys(used)[0]);
  assert.equal(failedBeforeWorkerLaunch(trial({ firstOutput: {} })), false, 'has output');
  assert.equal(failedBeforeWorkerLaunch(trial({ executionPolicy: 'normal-slot' })), false);
  const relaunch = trial();
  relaunch.steps[0]!.outputs = { failedPhase: WORKER_LAUNCH };
  assert.equal(failedBeforeWorkerLaunch(relaunch), false, 'an earlier worker may hold work');
  const ordinary = trial();
  ordinary.engineState = undefined;
  assert.equal(failedBeforeWorkerLaunch(ordinary), false, 'ordinary runs keep replay retention');
});

/** A stored run, since the launch phase of a capsule trial outlives the process. */
function storedRun(trial: boolean) {
  const { id } = createRun({ flowType: 'dev', project: 'proof', ticketOrPr: `row-${trial}` });
  if (trial) {
    const evalExperiment = {
      experimentId: 'experiment',
      experimentKey: 'key',
      experimentManifestPath: '/manifest.json',
      packagePath: '/package.json',
      candidateStrategyFingerprint: 'fingerprint',
      trialId: 'trial',
      blind: {
        version: 1 as const,
        baseSha: 'a'.repeat(40),
        problemDigest: 'problem',
        referenceCommits: [],
        referencePatchId: 'reference',
        forbiddenInputs: [],
      },
    };
    updateRun(id, { engineState: { ...getRun(id)!.engineState, evalExperiment } });
  }
  const io = new Map<string, { inputs?: object; outputs?: Record<string, unknown> }>();
  const worker = (fields: object) =>
    updateRun(id, {
      agentContexts: [
        {
          id: 'dev',
          role: 'dev',
          label: 'Dev',
          status: 'failed',
          slotId: null,
          runId: id,
          ...fields,
        },
      ],
    });
  return { id, io, worker, phase: () => io.get(id)?.outputs?.failedPhase };
}

test('only a capsule trial tells its first launch apart, and never from a reused worker', async () => {
  const trial = storedRun(true);
  const fresh = trackLaunchPhase(getRun(trial.id)!, trial.io);
  assert.equal(trial.phase(), BEFORE_WORKER_LAUNCH);
  trial.io.set(trial.id, {
    inputs: { slotId: 'slot' },
    outputs: { ...trial.io.get(trial.id)!.outputs, kept: 1 },
  });
  await fresh.onFreshLaunchAttempt();
  assert.deepEqual(trial.io.get(trial.id), {
    inputs: { slotId: 'slot' },
    outputs: { failedPhase: FIRST_WORKER_LAUNCH, kept: 1 },
  });
  fresh.onLaunchAttempt();
  await fresh.onFreshLaunchAttempt();
  assert.equal(trial.phase(), WORKER_LAUNCH, 'a reused worker stays recorded');

  const ordinary = storedRun(false);
  await trackLaunchPhase(getRun(ordinary.id)!, ordinary.io).onFreshLaunchAttempt();
  assert.equal(ordinary.phase(), WORKER_LAUNCH);
});

test('a retry or a restart after an unprompted launch is still before any work', async () => {
  const trial = storedRun(true);
  await trackLaunchPhase(getRun(trial.id)!, trial.io).onFreshLaunchAttempt();
  const onDisk = JSON.parse(readFileSync(runRecordPath(trial.id), 'utf8'));
  assert.equal(onDisk.engineState.evalExperiment.blind.unprompted, true, 'saved before the launch');
  const session = { startedAt: '2026-11-15T07:00:00Z', runnerSessionId: 'captured' };
  trial.worker(session);
  assert.equal(workerMayHaveStarted(getRun(trial.id)!), false);
  await trackLaunchPhase(getRun(trial.id)!, trial.io).onFreshLaunchAttempt();
  assert.equal(trial.phase(), FIRST_WORKER_LAUNCH);

  // That launch got the prompt. The next dispatch clears the marker, and must not forget it.
  trial.worker({ ...session, promptDeliveryStartedAt: '2026-11-15T07:00:01Z' });
  assert.equal(workerMayHaveStarted(getRun(trial.id)!), true);
  await trackLaunchPhase(getRun(trial.id)!, trial.io).onFreshLaunchAttempt();
  assert.equal(trial.phase(), WORKER_LAUNCH);
  trial.worker(session);
  await trackLaunchPhase(getRun(trial.id)!, trial.io).onFreshLaunchAttempt();
  assert.equal(trial.phase(), WORKER_LAUNCH, 'the prompted launch is remembered');
});
