import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createArtifactOnlyTrial } from './artifact-only-completion.test-support.js';

await import('../runtime/mock-pty.test-support.js');
const { captureRunOutput, failRunOutputCapture } = await import('../run-completion/output.js');
const { retainedRunTaskDirectory } = await import('../run-completion/retained-artifacts.js');
const { getRun, updateRun, updateRunStep } = await import('../runs/store.js');
const { RecordedEvidenceReadError } = await import('@farmslot/protocol');
const { assertRunGateReady, collectRunGateReadiness } = await import('./gate-prerequisites.js');
const { deleteTestRunIfPresent } = await import('./test-fixtures.js');

async function trial(t: test.TestContext, proofMode: 'state' | 'review' | 'visual' = 'state') {
  const taskDir = await mkdtemp(path.join(os.tmpdir(), 'artifact-only-completion-'));
  t.after(() => rm(taskDir, { recursive: true, force: true }));
  const result = await createArtifactOnlyTrial(taskDir, 'generic-project', proofMode);
  t.after(() => deleteTestRunIfPresent(result.run.id));
  return { ...result, taskDir };
}

test('artifact-only comparison evidence completes without an output-review decision', async (t) => {
  const { run } = await trial(t);
  assert.equal(run.decisions.length, 0);
  const readiness = await collectRunGateReadiness(run, null);
  assert.equal(readiness.state, 'ready', JSON.stringify(readiness.reasons));
  assert.equal(getRun(run.id)!.decisions.length, 0);

  // A report-producing production run still requires its captured review.
  updateRun(run.id, { lane: 'production', variant: null });
  const missingReview = await collectRunGateReadiness(getRun(run.id)!, null);
  assert.ok(missingReview.reasons.some(({ message }) => /captured output review/.test(message)));
});

test('comparison readiness uses captured bytes and refuses retained evidence corruption', async (t) => {
  const { run, directory } = await trial(t);
  await writeFile(path.join(directory, 'recipe-invocation.json'), '{}');
  assert.equal((await collectRunGateReadiness(run, null)).state, 'ready');

  const retained = path.join(
    await retainedRunTaskDirectory(run),
    'artifacts/recipe-runs/proof/recipe-invocation.json',
  );
  await chmod(retained, 0o600);
  await writeFile(retained, '{}');
  const corrupted = await collectRunGateReadiness(getRun(run.id)!, null);
  assert.ok(corrupted.reasons.some(({ code }) => code === 'evidence-validation-unavailable'));
});

test('comparison readiness refuses a failed artifact capture', async (t) => {
  const { run } = await trial(t);
  failRunOutputCapture(run.id, new Error('Missing referenced video'), true);
  const failedCapture = await collectRunGateReadiness(getRun(run.id)!, null);
  assert.equal(failedCapture.state, 'not-ready');
  assert.ok(failedCapture.reasons.some(({ code }) => code === 'evidence-validation-unavailable'));
});

// F219: 0b97288d/af00ac09 passed review, then COMPLETE refused their recorded claim verdicts.
test('eval and comparison completion retain unapproved claims without publication approval', async (t) => {
  const { run } = await trial(t, 'review');
  updateRun(run.id, {
    engineState: {
      evalExperiment: {
        experimentId: 'experiment-f219',
        experimentKey: 'f219',
        experimentManifestPath: '/unused/experiment-manifest.json',
        packagePath: '/unused/candidate.result-package.json',
        candidateStrategyFingerprint: 'candidate-f219',
        trialId: 'trial-f219',
      },
    },
  });
  const current = getRun(run.id)!;
  const evalState = current.engineState;
  const readiness = await collectRunGateReadiness(current, null);
  assert.deepEqual(
    readiness.reasons.map(({ code, evidencePolicy }) => ({ code, evidencePolicy })),
    [{ code: 'evidence-policy-unsatisfied', evidencePolicy: 'claim-verdict' }],
  );
  await assert.doesNotReject(assertRunGateReady(current, null, 'complete'));
  await assert.doesNotReject(assertRunGateReady(current, null, 'finalize'));
  await assert.rejects(
    assertRunGateReady(current, null, 'approve-publish'),
    /1 review claim awaiting code review \(AC-1\)\./,
  );
  // Gate-free comparisons defer judgments to separate cold reviews, even without eval metadata.
  updateRun(run.id, { engineState: undefined });
  await assert.doesNotReject(assertRunGateReady(getRun(run.id)!, null, 'complete'));
  await assert.doesNotReject(assertRunGateReady(getRun(run.id)!, null, 'finalize'));
  await assert.rejects(
    assertRunGateReady(getRun(run.id)!, null, 'approve-publish'),
    /1 review claim awaiting code review \(AC-1\)\./,
  );

  updateRun(run.id, { engineState: evalState });
  const retained = path.join(
    await retainedRunTaskDirectory(getRun(run.id)!),
    'artifacts/recipe-runs/proof/recipe-invocation.json',
  );
  await chmod(retained, 0o600);
  await writeFile(retained, '{}');
  await assert.rejects(assertRunGateReady(getRun(run.id)!, null, 'complete'), /evidence package/);
  updateRun(run.id, { engineState: undefined });
  await assert.rejects(assertRunGateReady(getRun(run.id)!, null, 'complete'), /evidence package/);
  await assert.rejects(assertRunGateReady(getRun(run.id)!, null, 'finalize'), /evidence package/);
});

// F238: 61cf9212's worker blocked before running its recipe; its output was never finalized.
test('a self-blocked eval output completes without the verdicts and proof it never produced', async (t) => {
  const { run } = await trial(t, 'review');
  updateRun(run.id, {
    engineState: {
      evalExperiment: {
        experimentId: 'experiment-f238',
        experimentKey: 'f238',
        experimentManifestPath: '/unused/experiment-manifest.json',
        packagePath: '/unused/candidate.result-package.json',
        candidateStrategyFingerprint: 'candidate-f238',
        trialId: 'trial-f238',
      },
    },
  });
  const evalState = getRun(run.id)!.engineState;
  const unselected = {
    recordedEvidence: async () => {
      throw new RecordedEvidenceReadError('evidence-selection-missing', 'No recipe attempt');
    },
  };
  const evidenceCodes = async (overrides = {}) =>
    (await collectRunGateReadiness(getRun(run.id)!, null, overrides)).reasons
      .filter(({ prerequisite }) => prerequisite === 'evidence')
      .map(({ code }) => code);
  assert.deepEqual(await evidenceCodes(unselected), ['evidence-validation-unavailable']);
  updateRunStep(run.id, 'monitor', {
    status: 'done',
    outputs: { evalWorkerBlocked: 'Recipe proof could not be completed' },
  });
  // No selected recipe attempt is the blocked worker's outcome; unreadable evidence still refuses.
  assert.deepEqual(await evidenceCodes(unselected), []);
  assert.deepEqual(
    await evidenceCodes({
      recordedEvidence: async () => {
        throw new RecordedEvidenceReadError('evidence-package-unverifiable', 'Changed bytes');
      },
    }),
    ['evidence-validation-unavailable'],
  );
  await assert.doesNotReject(assertRunGateReady(getRun(run.id)!, null, 'complete'));
  await assert.doesNotReject(assertRunGateReady(getRun(run.id)!, null, 'finalize'));
  await assert.rejects(
    assertRunGateReady(getRun(run.id)!, null, 'approve-publish'),
    /1 review claim awaiting code review \(AC-1\)\./,
  );
  // Outside an eval, a worker's blocked marker grants nothing.
  updateRun(run.id, { engineState: undefined });
  assert.deepEqual(await evidenceCodes(unselected), ['evidence-validation-unavailable']);
  updateRun(run.id, { engineState: evalState });
});

// F243: f74906ee kept its output review through REVIEW, then COMPLETE refused its
// awaiting-review claims, which only that output review can judge.
test('an output review judges claims awaiting review; other verdicts still refuse', async (t) => {
  const reviewed = async (proofMode: 'review' | 'visual') => {
    const { run, taskDir } = await trial(t, proofMode);
    const claims = JSON.parse(
      await readFile(
        path.join(taskDir, 'artifacts/recipe-runs/proof/acceptance-status.json'),
        'utf8',
      ),
    ) as { criteria: Array<{ verdict: string }>; recording: { status: string } };
    assert.equal(claims.criteria[0]?.verdict, proofMode === 'visual' ? 'weak' : 'awaiting-review');
    assert.equal(claims.recording.status, 'not-required');
    updateRun(run.id, { lane: 'validation', variant: null });
    await captureRunOutput(run.id, false, true);
    const current = getRun(run.id)!;
    assert.equal(current.decisions.filter(({ resolvedAt }) => !resolvedAt).length, 1);
    return current;
  };
  const awaiting = await reviewed('review');
  assert.deepEqual((await collectRunGateReadiness(awaiting, null)).reasons, []);
  await assert.doesNotReject(assertRunGateReady(awaiting, null, 'complete'));
  await assert.doesNotReject(assertRunGateReady(awaiting, null, 'finalize'));

  // A visual claim outside any recording is weak, not awaiting review.
  const weak = await reviewed('visual');
  await assert.rejects(
    assertRunGateReady(weak, null, 'complete'),
    /1 recorded claim has weak evidence \(AC-1\)\./,
  );
  // Comparison trials retain those claims for separate cold reviews.
  updateRun(awaiting.id, { lane: 'comparison', variant: 'candidate' });
  await assert.doesNotReject(assertRunGateReady(getRun(awaiting.id)!, null, 'complete'));
  await assert.rejects(
    assertRunGateReady(getRun(awaiting.id)!, null, 'approve-publish'),
    /1 review claim awaiting code review \(AC-1\)\./,
  );
});
