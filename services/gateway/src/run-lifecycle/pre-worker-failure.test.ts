import assert from 'node:assert/strict';
import test from 'node:test';

import { makeRun } from '../run-engine/test-fixtures.js';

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
  assert.equal(failedBeforeWorkerLaunch(trial({ firstOutput: {} })), false, 'has output');
  assert.equal(failedBeforeWorkerLaunch(trial({ executionPolicy: 'normal-slot' })), false);
  const relaunch = trial();
  relaunch.steps[0]!.outputs = { failedPhase: WORKER_LAUNCH };
  assert.equal(failedBeforeWorkerLaunch(relaunch), false, 'an earlier worker may hold work');
  const ordinary = trial();
  ordinary.engineState = undefined;
  assert.equal(failedBeforeWorkerLaunch(ordinary), false, 'ordinary runs keep replay retention');
});

test('a fresh launch is the first worker only when no earlier one may have run', () => {
  const run = makeRun({ steps: [{ name: 'dispatch', status: 'running' }] });
  const io = new Map<string, { inputs?: object; outputs?: Record<string, unknown> }>();
  const phase = () => io.get(run.id)?.outputs?.failedPhase;
  const fresh = trackLaunchPhase(run, io);
  assert.equal(phase(), BEFORE_WORKER_LAUNCH);
  io.set(run.id, { inputs: { slotId: 'slot' }, outputs: { ...io.get(run.id)!.outputs, kept: 1 } });
  fresh.onFreshLaunchAttempt();
  assert.deepEqual(io.get(run.id), {
    inputs: { slotId: 'slot' },
    outputs: { failedPhase: FIRST_WORKER_LAUNCH, kept: 1 },
  });
  fresh.onLaunchAttempt();
  fresh.onFreshLaunchAttempt();
  assert.equal(phase(), WORKER_LAUNCH, 'a reused worker stays recorded');
});
