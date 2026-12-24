// Real engine, run store and manifests on disk: a trial whose run fails before its worker starts.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { EvalBlindTrial } from '@farmslot/protocol';

import { evalTrialResultGet } from '../methods/eval.js';
import { startRun } from '../run-engine/orchestrator.js';
import { deleteTestRunIfPresent } from '../run-engine/test-fixtures.js';
import { BEFORE_WORKER_LAUNCH, WORKER_LAUNCH } from '../run-lifecycle/pre-worker-failure.js';
import { createRun, getRun, updateRun, updateRunStep } from '../runs/store.js';

import { firstOutputFixture } from './first-output.test-support.js';
import {
  finalizeEvalResultPackageForRun,
  freezeEvalFirstOutputPackage,
  readEvalExperimentManifest,
  readResultPackageManifest,
  unavailableDiff,
  updateEvalExperimentManifest,
  writeResultPackageManifest,
} from './package-store.js';
import { reopenPreWorkerTrial, settlePreWorkerTrial } from './pre-worker-trial.js';
import { candidateWriteLease } from './trial-admission.js';
import { FIRST_OUTPUT_PENDING } from './trial-comparison-eligibility.js';

/** A started trial as eval.trial.start leaves it: a running row and a draft package. */
async function startedTrial(t: test.TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'pre-worker-trial-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = createRun({
    project: 'pre-worker-fixture',
    flowType: 'fix-bug',
    mode: 'autonomous',
    ticketOrPr: 'EVAL-PRE-WORKER',
    completionPolicy: 'artifact-only',
    lane: 'comparison',
    variant: 'pre-worker',
  });
  t.after(() => deleteTestRunIfPresent(run.id));
  const fixture = await firstOutputFixture(root, run);
  const experiment = fixture.engineState!.evalExperiment!;
  const { firstOutput, ...blind } = experiment.blind!;
  const setBlind = (value: EvalBlindTrial) =>
    updateRun(run.id, {
      engineState: { ...fixture.engineState, evalExperiment: { ...experiment, blind: value } },
    });
  setBlind(blind);
  updateRun(run.id, { taskFile: fixture.taskFile });
  const draft = await readResultPackageManifest(experiment.packagePath);
  await writeResultPackageManifest(experiment.packagePath, {
    ...draft,
    comparisonEligibility: FIRST_OUTPUT_PENDING,
    diff: unavailableDiff('eval-diff-pending'),
    missingData: ['candidate-run-pending', 'eval-diff-pending', 'rubric-unreviewed'],
  });
  const stored = async () => ({
    pkg: await readResultPackageManifest(experiment.packagePath),
    trial: (await readEvalExperimentManifest(experiment.experimentManifestPath)).trials[0]!,
  });
  /** The worker finishes, in a project that has no judge: ready for COMPLETE to finalize. */
  const workerFinishes = async () => {
    setBlind({ ...blind, firstOutput });
    updateRunStep(run.id, 'review', {
      status: 'done',
      outputs: { skipped: true, reason: 'disabled-for-project' },
    });
    await freezeEvalFirstOutputPackage(getRun(run.id)!, {});
  };
  return { runId: run.id, experiment, stored, workerFinishes };
}

const failAt = (runId: string, name: string, failedPhase?: string) =>
  updateRun(runId, {
    status: 'failed',
    completedAt: '2026-12-24T05:00:00.000Z',
    steps: getRun(runId)!.steps.map((step) =>
      step.name === name
        ? { ...step, status: 'failed' as const, outputs: failedPhase ? { failedPhase } : {} }
        : step,
    ),
  });

test('the engine ends the trial of a run that fails before its worker starts', async (t) => {
  const { runId, stored } = await startedTrial(t);
  // The project has no slot, so FIND_SLOT refuses.
  await startRun(runId);
  assert.equal(getRun(runId)?.status, 'failed');
  const { pkg, trial } = await stored();
  assert.equal(trial.status, 'failed');
  assert.equal(trial.completedAt, getRun(runId)!.completedAt);
  assert.equal(trial.packageHash, pkg.packageHash);
  assert.equal(pkg.status, 'final');
  assert.equal(pkg.comparisonEligibility?.status, 'invalid');
  assert.equal(pkg.diff.missingReason, 'eval-diff-missing');
  assert.deepEqual(pkg.missingData, [
    'worker-never-started',
    'eval-diff-missing',
    'rubric-unreviewed',
  ]);
});

for (const step of ['grade', 'prepare'])
  test(`eval.trial.result.get ends a trial left open by a failed ${step}`, async (t) => {
    const { runId, stored } = await startedTrial(t);
    failAt(runId, step);
    assert.equal((await stored()).trial.status, 'running');
    const [first, second] = await Promise.all([
      evalTrialResultGet({ runId }),
      evalTrialResultGet({ runId }),
    ]);
    for (const result of [first, second]) {
      assert.equal(result.candidatePackage.status, 'final');
      assert.equal(result.comparisonEligibility?.status, 'invalid');
      assert.equal(result.experimentManifest?.trials[0]?.status, 'failed');
    }
    assert.equal(first.candidatePackage.packageHash, second.candidatePackage.packageHash);
  });

test('a replay reopens the trial, and its worker output is then finalized', async (t) => {
  const { runId, stored, workerFinishes } = await startedTrial(t);
  const before = await stored();
  failAt(runId, 'dispatch', BEFORE_WORKER_LAUNCH);
  await settlePreWorkerTrial(runId);
  assert.equal((await stored()).pkg.status, 'final');
  // The engine reopens it before the first step it drives; here every step is already done.
  updateRun(runId, {
    status: 'completing',
    completedAt: undefined,
    steps: getRun(runId)!.steps.map((step) => ({ ...step, status: 'done' as const })),
  });
  await startRun(runId);
  const reopened = await stored();
  assert.equal(reopened.trial.status, 'running');
  assert.equal(reopened.trial.completedAt, undefined);
  assert.equal(reopened.trial.packageHash, reopened.pkg.packageHash);
  assert.equal(reopened.pkg.status, 'draft');
  assert.equal(reopened.pkg.finalizedAt, undefined);
  assert.deepEqual(reopened.pkg.missingData, before.pkg.missingData);
  assert.deepEqual(reopened.pkg.diff, before.pkg.diff);
  assert.deepEqual(reopened.pkg.comparisonEligibility, FIRST_OUTPUT_PENDING);
  // The replay's worker finishes: its output is frozen and COMPLETE finalizes the package.
  await workerFinishes();
  await finalizeEvalResultPackageForRun(getRun(runId)!);
  const finished = await stored();
  assert.deepEqual([finished.pkg.status, finished.trial.status], ['final', 'final']);
  assert.equal(finished.trial.packageHash, finished.pkg.packageHash);
  assert.equal(finished.pkg.diff.available, true);
  // A package some worker produced is never reopened.
  await reopenPreWorkerTrial(runId);
  assert.deepEqual((await stored()).pkg, finished.pkg);
});

test('a replay that begins while the failure is being recorded still reopens the trial', async (t) => {
  const { runId, experiment, stored } = await startedTrial(t);
  const draft = (await stored()).pkg;
  failAt(runId, 'prepare');
  await settlePreWorkerTrial(runId);
  const settled = (await stored()).pkg;
  // Back to the moment before that settlement wrote the package, still holding its lease.
  await writeResultPackageManifest(experiment.packagePath, draft);
  const settling = candidateWriteLease();
  await settling.acquire(path.resolve(path.dirname(experiment.packagePath), '../..'), undefined);
  updateRun(runId, { status: 'preparing', completedAt: undefined });
  const reopened = reopenPreWorkerTrial(runId);
  await Promise.race([reopened, delay(100)]);
  await writeResultPackageManifest(experiment.packagePath, settled);
  settling.release();
  await reopened;
  const { pkg, trial } = await stored();
  assert.deepEqual([pkg.status, trial.status], ['draft', 'running']);
});

test('trials that end while others are recorded keep every row of the experiment', async (t) => {
  const { runId, experiment, stored, workerFinishes } = await startedTrial(t);
  const { trial } = await stored();
  const file = experiment.experimentManifestPath;
  const record = (trialId: string) =>
    updateEvalExperimentManifest(file, ({ trials }) => ({
      trials: [...trials, { ...trial, trialId, runId: trialId }],
    }));
  const ids = async () =>
    (await readEvalExperimentManifest(file)).trials.map((row) => `${row.trialId}:${row.status}`);
  failAt(runId, 'prepare');
  await Promise.all([record('b'), settlePreWorkerTrial(runId), record('c')]);
  assert.deepEqual((await ids()).sort(), ['b:running', 'c:running', 'trial:failed']);
  updateRun(runId, { status: 'completing', completedAt: undefined });
  await reopenPreWorkerTrial(runId);
  await workerFinishes();
  await Promise.all([record('d'), finalizeEvalResultPackageForRun(getRun(runId)!), record('e')]);
  assert.deepEqual((await ids()).sort(), [
    'b:running',
    'c:running',
    'd:running',
    'e:running',
    'trial:final',
  ]);
});

test('a failure after the worker launched, or a live run, keeps its trial open', async (t) => {
  const { runId, stored } = await startedTrial(t);
  await settlePreWorkerTrial(runId);
  assert.equal((await stored()).trial.status, 'running');
  failAt(runId, 'dispatch', WORKER_LAUNCH);
  await evalTrialResultGet({ runId });
  assert.deepEqual(
    [(await stored()).trial.status, (await stored()).pkg.status],
    ['running', 'draft'],
  );
});

test('a run that fails while its trial start still writes is ended after that write', async (t) => {
  const { runId, experiment, stored } = await startedTrial(t);
  const start = candidateWriteLease();
  await start.acquire(path.resolve(path.dirname(experiment.packagePath), '../..'), undefined);
  failAt(runId, 'find-slot');
  const settled = settlePreWorkerTrial(runId);
  const draft = (await stored()).pkg;
  await writeResultPackageManifest(experiment.packagePath, { ...draft, familyId: 'late-write' });
  start.release();
  await settled;
  const { pkg, trial } = await stored();
  assert.deepEqual([pkg.status, pkg.familyId, trial.status], ['final', 'late-write', 'failed']);
});
