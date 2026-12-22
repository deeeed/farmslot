// A native eval trial is refused through the real eval.trial.start while a machine it could land on
// still runs a native host from before its last deploy.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';

import { WebSocket } from 'ws';

import {
  type EvalExperimentCreateResult,
  type EvalTrialStartParams,
  type EvalTrialStartResult,
  Methods,
  type Run,
} from '@farmslot/protocol';

import '../runtime/mock-pty.test-support.js';

import { COVERAGE_PROJECT, createCoverageFarm } from './native-coverage.test-support.js';

const farm = createCoverageFarm();
const { routeRunMethod } = await import('../server/run-route.js');
const { noteNativeHostState, registerNode, unregisterByWs } =
  await import('../fleet/machine-registry.js');
const { getAllRuns, updateRun, deleteRun } = await import('../runs/store.js');
const { writeResultPackageManifest } = await import('./package-store.js');
const { makeEvalResultPackage, makeRun } = await import('../run-engine/test-fixtures.js');
const { makeVars } = await import('../runners/test-fixtures.js');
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

const skew = (machine: string, nativeHostSkew: boolean) =>
  noteNativeHostState(machine, { nativeHostSkew, nativeHostRuntimeVersion: '0.53.0' });

test('eval.trial.start refuses a native trial on a stale native host before any run exists', async () => {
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
      transport: 'native',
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
  skew('beta', false);
  await assert.rejects(start({ trialId: 'refreshed', slotId: 'beta-1' }), admitted);
});

test('a host that went stale after admission is refused at dispatch, a retained worker is not', async () => {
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
  const dispatch = (retained: boolean, subject = run) =>
    verifyBlindTrialWorkerForDispatch(subject, retained, {
      vars: makeVars({ machine: 'alpha' }),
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
  skew('alpha', true);
  await assert.rejects(dispatch(false), { code: 'EVAL_NATIVE_HOST_STALE' });
  // Past the guard, this fixture has no capsule to verify, which is the next refusal.
  const checked = /lacks blind-trial provenance/u;
  await assert.rejects(dispatch(true), checked);
  await assert.rejects(dispatch(false, { ...run, transport: 'tmux' }), checked);
  await dispatch(false, { ...run, engineState: {} });
  skew('alpha', false);
  await assert.rejects(dispatch(false), checked);
});
