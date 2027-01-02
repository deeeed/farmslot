// A native eval trial is refused through the real eval.trial.start while a machine it could land on
// runs a native host whose protocol or eval capsule its last deploy left behind. Build drift alone
// is admitted, and the trial records the host it ran on.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';

import { WebSocket } from 'ws';

import { NATIVE_HOST_EVAL_CAPSULE_VERSION } from '@farmslot/agent-runtime/native/ipc';
import {
  type EvalBlindTrial,
  type EvalExperimentCreateResult,
  type EvalTrialStartParams,
  type EvalTrialStartResult,
  Methods,
  type NodeNativeHostState,
  primaryRoleForFlow,
  type Run,
} from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import { COVERAGE_PROJECT, createCoverageFarm } from './native-coverage.test-support.js';

const farm = createCoverageFarm();
// alpha is the gateway's own machine, beta a remote node: each has its own native host.
const beta = path.join(farm.root, 'pool/beta.json');
writeFileSync(
  beta,
  JSON.stringify({ ...JSON.parse(readFileSync(beta, 'utf8')), host: 'beta.invalid' }),
);
const { routeRunMethod } = await import('../server/run-route.js');
const { getNode, noteNativeHostState, registerNode, unregisterByWs } =
  await import('../fleet/machine-registry.js');
const { createRun, getAllRuns, getRun, updateRun, deleteRun } = await import('../runs/store.js');
const { writeResultPackageManifest } = await import('./package-store.js');
const { makeEvalResultPackage, makeRun } = await import('../run-engine/test-fixtures.js');
const { nativeSessionManager } = await import('../runners/native/manager.js');
const { NativeWorkerOperationUncertainError } = await import('../runners/native/worker-error.js');
const { wrapRetainedNativeLaunchError } = await import('../runners/native/host-skew-launch.js');
const { makeVars } = await import('../runners/test-fixtures.js');
const { recordTrialNativeHost } = await import('./trial-native-host.js');
const { verifyBlindTrialWorkerForDispatch } = await import('./blind-trial-browser.js');

// Nothing listens on the discard port: these nodes are registered, and never run a command.
const sockets = ['alpha', 'beta'].map((machine) => {
  const socket = new WebSocket('ws://127.0.0.1:9');
  socket.on('error', () => {}); // The refused connection is the point.
  registerNode(machine, process.pid, socket);
  return socket;
});
after(async () => {
  for (const socket of sockets) unregisterByWs(socket);
  for (const run of getAllRuns()) {
    updateRun(run.id, { status: 'cancelled' });
    await deleteRun(run.id);
  }
  farm.dispose();
});

async function call<T>(method: string, params: unknown): Promise<T> {
  const result = await routeRunMethod(method, params, {
    callerConnected: () => true,
    emit: () => {},
    broadcast: () => {},
  });
  assert.ok(result.handled);
  return result.value as T;
}

// Without eval facts this is a node or host from before the eval capsule version.
const skew = (machine: string, nativeHostSkew: boolean, facts: NodeNativeHostState = {}) =>
  noteNativeHostState(machine, { nativeHostSkew, nativeHostRuntimeVersion: '0.53.0', ...facts });
const BUILD = 'b'.repeat(64);
const compatible: NodeNativeHostState = {
  nativeHostRuntimeBuild: BUILD,
  nativeHostEvalCapsuleVersion: NATIVE_HOST_EVAL_CAPSULE_VERSION,
  nativeHostEvalCapsuleIncompatible: false,
};

test('eval.trial.start refuses a native trial on a stale native host before any run exists', async (t) => {
  const current = nativeSessionManager.metadata();
  const baseSha = farm.commits.jsOnV1;
  const headSha = 'c'.repeat(40);
  const packagePath = path.join(farm.root, 'source/artifacts/result-packages/reference.json');
  mkdirSync(path.dirname(packagePath), { recursive: true });
  writeFileSync(
    path.join(farm.root, 'source/artifacts/reference.diff'),
    'diff --git a/value.ts b/value.ts\n--- a/value.ts\n+++ b/value.ts\n@@ -1 +1 @@\n-old\n+fixed\n',
  );
  await writeResultPackageManifest(
    packagePath,
    makeEvalResultPackage({
      project: COVERAGE_PROJECT,
      role: 'reference',
      source: { kind: 'git-ref', ref: 'main', baseSha, headSha },
      diff: {
        source: 'artifact',
        available: true,
        files: 1,
        additions: 1,
        deletions: 1,
        kind: 'contribution',
        baseSha,
        headSha,
        artifactPath: 'artifacts/reference.diff',
      },
    }),
  );
  const created = await call<EvalExperimentCreateResult>(Methods.EVAL_EXPERIMENT_CREATE, {
    project: COVERAGE_PROJECT,
    taskProfile: 'fix-bug',
    source: { kind: 'package', packagePath },
    objective: 'Correct the example behavior.',
    datasetId: 'holdout',
    datasetItemId: 'item-1',
    nativeCoverage: 'skip',
  });
  const start = (extra: Partial<EvalTrialStartParams>) =>
    call<EvalTrialStartResult>(Methods.EVAL_TRIAL_START, {
      project: COVERAGE_PROJECT,
      experimentManifestPath: created.experimentManifestPath,
      axes: { runner: { name: 'claude' }, model: { name: 'opus' } },
      runner: 'claude',
      model: 'opus',
      nativeCoverage: 'skip',
      ...extra,
    });

  skew('beta', true);
  // No validation prefix: a queued cell waits for the host instead of failing for good.
  const stale = {
    code: 'EVAL_NATIVE_HOST_STALE',
    message: /^Native eval trial refused: beta still runs native\/host\.js runtime 0\.53\.0/u,
    userAction: /native sessions on beta go idle/u,
  };
  await assert.rejects(start({}), stale, 'an unrestricted trial could land on beta');
  await assert.rejects(start({ slotId: 'beta-1' }), stale);
  await assert.rejects(start({ allowedSlots: ['alpha-1', 'beta-1'] }), stale);
  assert.deepEqual(getAllRuns(), [], 'no refused start left a run');

  // Past the guard, this gateway has no signed-in native owner, which is the next refusal.
  const admitted = { message: /no authenticated principal matches/u };
  await assert.rejects(start({ trialId: 'elsewhere', slotId: 'alpha-1' }), admitted);
  assert.ok((await start({ trialId: 'terminal', slotId: 'beta-1', transport: 'tmux' })).run);
  // Another eval capsule version, or a protocol the node cannot serve.
  for (const nativeHostEvalCapsuleVersion of [
    NATIVE_HOST_EVAL_CAPSULE_VERSION,
    NATIVE_HOST_EVAL_CAPSULE_VERSION + 1,
  ]) {
    skew('beta', true, {
      ...compatible,
      nativeHostEvalCapsuleVersion,
      nativeHostEvalCapsuleIncompatible: true,
    });
    await assert.rejects(start({ slotId: 'beta-1' }), stale);
  }
  // A node on another release than this gateway (older v1 or newer) judges its host compatible by its own version.
  for (const mismatchedVersion of [
    NATIVE_HOST_EVAL_CAPSULE_VERSION - 1,
    NATIVE_HOST_EVAL_CAPSULE_VERSION + 1,
  ]) {
    for (const skewed of [true, false]) {
      skew('beta', skewed, { ...compatible, nativeHostEvalCapsuleVersion: mismatchedVersion });
      await assert.rejects(start({ slotId: 'beta-1' }), {
        code: 'EVAL_NATIVE_HOST_STALE',
        message: new RegExp(
          `eval capsule version ${mismatchedVersion}.*this gateway needs version ${NATIVE_HOST_EVAL_CAPSULE_VERSION}`,
          'u',
        ),
      });
    }
  }
  // Build drift alone: admitted while the host still waits to refresh.
  skew('beta', true, compatible);
  await assert.rejects(start({ trialId: 'drifted', slotId: 'beta-1' }), admitted);
  assert.equal(getNode('beta')?.nativeHostSkew, true);
  skew('beta', false);
  await assert.rejects(start({ trialId: 'refreshed', slotId: 'beta-1' }), admitted);

  // A local slot launches on the gateway's own host, whatever the node service there reports.
  skew('alpha', true);
  await assert.rejects(start({ trialId: 'local', slotId: 'alpha-1' }), admitted);
  skew('alpha', false);
  const local = t.mock.method(nativeSessionManager, 'metadata', () => ({
    ...current,
    hostUpdatePending: true,
    hostRuntimeVersion: '0.52.0',
    hostEvalCapsuleVersion: undefined,
    hostEvalCapsuleIncompatible: true,
  }));
  await assert.rejects(start({ slotId: 'alpha-1' }), {
    code: 'EVAL_NATIVE_HOST_STALE',
    message: /: alpha still runs native\/host\.js runtime 0\.52\.0/u,
  });
  await assert.rejects(start({ trialId: 'remote', slotId: 'beta-1' }), admitted);
  local.mock.mockImplementation(() => ({
    ...current,
    hostUpdatePending: true,
    hostRuntimeVersion: '0.52.0',
    hostEvalCapsuleVersion: NATIVE_HOST_EVAL_CAPSULE_VERSION,
    hostEvalCapsuleIncompatible: false,
  }));
  await assert.rejects(start({ trialId: 'local-drifted', slotId: 'alpha-1' }), admitted);
  local.mock.restore();
});

test('a host that went stale after admission is refused at dispatch, a worker it already has is not', async (t) => {
  const run: Run = { ...makeRun(), transport: 'native' };
  run.engineState = {
    evalExperiment: {
      experimentId: 'experiment',
      experimentKey: 'experiment',
      experimentManifestPath: '/experiment.json',
      packagePath: '/package.json',
      candidateStrategyFingerprint: 'fixture',
      trialId: 'trial',
    },
  };
  const dispatch = (subject: Run, slot: { machine: string; host: string }) =>
    verifyBlindTrialWorkerForDispatch(subject, false, {
      vars: makeVars(slot),
      project: {
        projectName: 'fixture',
        projectConfig: '/fixture/project.json',
        projectFixturesDir: '/fixture/fixtures',
        projectTemplatesDir: '/fixture/templates',
        runtimeDir: '.runtime',
        artifactDir: 'artifacts',
        projectJson: {},
      },
      runner: 'claude',
      safetyTier: 'dangerous',
    });
  const remote = { machine: 'beta', host: 'beta.invalid' };
  skew('beta', true);
  await assert.rejects(dispatch(run, remote), { code: 'EVAL_NATIVE_HOST_STALE' });
  // Past the guard, this fixture has no capsule to verify, which is the next refusal.
  const checked = /lacks blind-trial provenance/u;
  await assert.rejects(dispatch({ ...run, transport: 'tmux' }, remote), checked);
  await dispatch({ ...run, engineState: {} }, remote);
  skew('beta', true, compatible);
  await assert.rejects(dispatch(run, remote), checked, 'build drift alone reaches the capsule');
  skew('beta', false);
  await assert.rejects(dispatch(run, remote), checked);

  // A reservation saved by a gateway that stopped before, or while, it sent the launch.
  process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID = 'operator';
  t.after(() => delete process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID);
  const local = { machine: 'alpha', host: 'localhost' };
  const reserved = (saved: { launchDigest?: string; generation?: string }): Run => ({
    ...run,
    agentContexts: [
      {
        id: 'worker',
        role: primaryRoleForFlow(run.flowType),
        label: 'Worker',
        status: 'working',
        slotId: 'alpha-1',
        runId: run.id,
        target: null,
        nativeSession: {
          ownerPrincipalId: 'operator',
          executionNodeId: 'local',
          commandId: 'command',
          sessionId: 'session',
          leaseId: '00000000-0000-4000-8000-000000000000',
          ...saved,
        },
      },
    ],
  });
  const current = nativeSessionManager.metadata();
  await assert.rejects(dispatch(reserved({}), local), checked, 'the host is current');
  t.mock.method(nativeSessionManager, 'metadata', () => ({
    ...current,
    hostUpdatePending: true,
    hostRuntimeVersion: '0.52.0',
    hostEvalCapsuleVersion: undefined,
    hostEvalCapsuleIncompatible: true,
  }));
  for (const saved of [{}, { launchDigest: 'digest' }])
    await assert.rejects(dispatch(reserved(saved), local), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^Native eval trial refused: alpha still runs/u);
      // Dispatch reports it as it is: nothing was launched, so nothing is uncertain.
      assert.equal(wrapRetainedNativeLaunchError(error), error);
      return true;
    });
  const confirmed = reserved({ launchDigest: 'digest', generation: 'one' });
  await assert.rejects(dispatch(confirmed, local), (error: unknown) => {
    // It ran once and its host lost it, so what became of it is uncertain.
    assert.ok(wrapRetainedNativeLaunchError(error) instanceof NativeWorkerOperationUncertainError);
    return /^Native eval trial refused: alpha still runs/u.test(String((error as Error).message));
  });
  t.mock.method(nativeSessionManager, 'list', async () => [
    {
      id: 'session',
      executionNodeId: 'local',
      runner: 'claude',
      model: 'opus',
      cwd: farm.repo('alpha-1'),
      state: 'working',
      createdAt: '2026-12-22T00:00:00.000Z',
      updatedAt: '2026-12-22T00:00:00.000Z',
    },
  ]);
  await assert.rejects(dispatch(reserved({ launchDigest: 'digest' }), local), checked);
  await assert.rejects(dispatch(confirmed, local), checked, 'the host still has it');

  // A saved route naming the machine is judged by that node, though the slot is local now.
  const routed = reserved({ launchDigest: 'digest' });
  routed.agentContexts![0]!.nativeSession!.executionNodeId = 'alpha';
  await assert.rejects(dispatch(routed, local), checked, 'node current, own host stale');
  t.mock.method(nativeSessionManager, 'metadata', () => current);
  skew('alpha', true);
  // The stale node is asked for the session; this fixture's node cannot answer.
  await assert.rejects(dispatch(routed, local), (error: Error) => !checked.test(error.message));
  skew('alpha', false);
});

test('a trial records the host that started its worker process', async () => {
  const blind: EvalBlindTrial = {
    version: 1,
    baseSha: 'a'.repeat(40),
    problemDigest: 'digest',
    referenceCommits: [],
    referencePatchId: 'patch',
    forbiddenInputs: [],
  };
  const seed = await createRun({
    flowType: 'dev',
    project: COVERAGE_PROJECT,
    ticketOrPr: 'HOST-1',
  });
  updateRun(seed.id, {
    engineState: {
      evalExperiment: {
        experimentId: 'experiment',
        experimentKey: 'experiment',
        experimentManifestPath: '/experiment.json',
        packagePath: '/package.json',
        candidateStrategyFingerprint: 'fixture',
        trialId: 'trial',
        blind,
      },
    },
  });
  const role = primaryRoleForFlow('dev');
  const recorded = () => getRun(seed.id)?.engineState?.evalExperiment?.blind?.nativeHost;
  const reply = (generation: string, hostUpdatePending: boolean) => ({
    generation,
    nativeHost: {
      workerGeneration: generation,
      hostRuntimeBuild: BUILD,
      hostEvalCapsuleVersion: NATIVE_HOST_EVAL_CAPSULE_VERSION,
      hostUpdatePending,
    },
  });
  const launched = reply('one', true);

  await recordTrialNativeHost(seed.id, 'review', launched);
  assert.equal(recorded(), undefined, 'only the trial worker is recorded');
  await recordTrialNativeHost(seed.id, role, launched);
  assert.deepEqual(recorded(), launched.nativeHost);

  // The same worker process, reconciled: what held when it started stands.
  await recordTrialNativeHost(seed.id, role, reply('one', false));
  await recordTrialNativeHost(seed.id, role, { generation: 'one' });
  assert.deepEqual(recorded(), launched.nativeHost);

  // Resumed after a refresh that kept the build, as for an environment change.
  const resumed = reply('two', false);
  await recordTrialNativeHost(seed.id, role, resumed);
  assert.deepEqual(recorded(), resumed.nativeHost);

  // Facts about another process, or malformed ones, are not recorded as this worker's.
  await recordTrialNativeHost(seed.id, role, { ...reply('one', true), generation: 'three' });
  assert.equal(recorded(), undefined);
  // A node's reply is untyped: matching generations that name no process are not one.
  for (const generation of [42, '']) {
    const malformed: ReturnType<typeof reply> = JSON.parse(
      JSON.stringify({
        generation,
        nativeHost: { ...launched.nativeHost, workerGeneration: generation },
      }),
    );
    await recordTrialNativeHost(seed.id, role, malformed);
    assert.equal(recorded(), undefined);
  }
  const partial = reply('four', false);
  partial.nativeHost.hostRuntimeBuild = 'dev build';
  await recordTrialNativeHost(seed.id, role, partial);
  assert.deepEqual(recorded(), {
    workerGeneration: 'four',
    hostEvalCapsuleVersion: NATIVE_HOST_EVAL_CAPSULE_VERSION,
    hostUpdatePending: false,
  });

  // Another process on a host nobody named: no record, rather than the previous host.
  await recordTrialNativeHost(seed.id, role, { generation: 'five' });
  assert.equal(recorded(), undefined);
});

test("the gateway's own native client passes the version a trial worker's host must have", async (t) => {
  const { NativeSessionClient } = await import('@farmslot/agent-runtime/native');
  const sent: unknown[] = [];
  for (const method of ['ensureWorker', 'resumeWorker'] as const)
    t.mock.method(NativeSessionClient.prototype, method, async (...args: unknown[]) => {
      sent.push(args[3]);
    });
  const { routeNativeWorkerSession } =
    await import('@farmslot/agent-runtime/native/worker-service');
  const { NATIVE_WORKER_ENSURE, NATIVE_WORKER_RESUME } =
    await import('@farmslot/agent-runtime/native/worker-launch');
  for (const method of [NATIVE_WORKER_ENSURE, NATIVE_WORKER_RESUME])
    await routeNativeWorkerSession(nativeSessionManager, 'operator', method, {
      sessionId: 'session',
      resumeSessionId: method === NATIVE_WORKER_RESUME ? 'conversation' : undefined,
      generation: 'one',
      commandId: 'command',
      runner: 'claude',
      cwd: '/work',
      launch: {
        leaseId: '00000000-0000-4000-8000-000000000000',
        safetyTier: 'sandboxed',
        environment: { set: {}, unset: [] },
      },
      evalCapsuleVersion: NATIVE_HOST_EVAL_CAPSULE_VERSION,
    });
  assert.deepEqual(sent, [NATIVE_HOST_EVAL_CAPSULE_VERSION, NATIVE_HOST_EVAL_CAPSULE_VERSION]);
});
