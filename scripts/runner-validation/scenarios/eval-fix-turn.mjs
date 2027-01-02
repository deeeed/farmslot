// An eval trial that opted in to `reviewMaxRetries: 2`: the judge and the first re-review report
// issues, the same worker fixes twice, the last re-review passes, and the package keeps both outputs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { writeResultPackageManifest } from '../../../services/gateway/src/evals/package-store.js';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/** Admits a trial with `reviewMaxRetries: 2` and starts it on a worker that calls no model. */
export async function startOptedTrial(c, worker = {}) {
  const project = `recovery-${c.name}`;
  const baseSha = c.git('rev-parse', 'HEAD');
  const reference = path.join(c.stack.fixture, 'node-home', 'eval-fix-reference');
  await mkdir(path.join(reference, 'artifacts/packages'), { recursive: true });
  await writeFile(
    path.join(reference, 'reference.diff'),
    "diff --git a/src/index.ts b/src/index.ts\n--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1 +1 @@\n-export const fixture = 'restart-invariant';\n+export const fixture = 'the-reference-answer';\n",
  );
  const packagePath = path.join(reference, 'artifacts/packages/reference.result-package.json');
  const at = new Date().toISOString();
  const headSha = 'e'.repeat(40);
  await writeResultPackageManifest(packagePath, {
    version: 1,
    kind: 'result-package',
    packageId: 'hidden-answer-package',
    packageHash: '',
    status: 'final',
    createdAt: at,
    finalizedAt: at,
    project,
    familyId: 'hidden-answer-family',
    objectiveHash: 'fixture-objective',
    taskProfile: 'dev',
    role: 'reference',
    source: { kind: 'git-ref', ref: headSha, baseSha, headSha },
    baseline: { source: 'local-git', baseSha, capturedAt: at },
    diff: {
      source: 'artifact',
      available: true,
      files: 1,
      additions: 1,
      deletions: 1,
      kind: 'contribution',
      baseSha,
      headSha,
      artifactPath: 'reference.diff',
    },
    axes: {},
    visualEvidence: [],
    validationEvidence: [],
    reviewEvidence: [],
    outcomeClaims: [],
    missingData: [],
  });
  const experiment = await c.call('eval.experiment.create', {
    project,
    source: { kind: 'package', packagePath },
    taskProfile: 'dev',
    familyId: 'hidden-answer-family',
    objective: 'Apply the fixture revision.',
  });
  const trial = await c.call('eval.trial.start', {
    project,
    experimentManifestPath: experiment.experimentManifestPath,
    axes: {},
    runner: 'codex',
    model: 'gpt-6.2-sol',
    transport: 'tmux',
    reviewMaxRetries: 2,
    postFreezeDebrief: false,
    slotId: c.slotId,
    allowedSlots: [c.slotId],
    trialId: 'one-fix',
  });
  assert.equal(trial.run.engineState.evalExperiment.reviewMaxRetries, 2);
  // The trial API takes model runners only. Its admitted state moves to the stand-in run unchanged.
  await c.call('run.cancel', { runId: trial.run.id, reason: 'scripted stand-in' });
  await c.start({
    flowType: 'dev',
    mode: undefined,
    lane: 'comparison',
    variant: 'scripted',
    completionPolicy: 'artifact-only',
    initialContext: undefined,
    ticketOrPr: trial.run.ticketOrPr,
    // The scripted worker cannot prove a criterion.
    ticketData: { ...trial.run.ticketData, acceptanceCriteria: [] },
    startRef: baseSha,
    startRefSource: { kind: 'manual' },
    engineState: {
      evalExperiment: trial.run.engineState.evalExperiment,
    },
    reviewMode: undefined,
    reviewValidationDepth: undefined,
    reviewSequence: undefined,
    ...worker,
  });
}

export const reviewsOf = (run) => run.agentContexts?.filter(({ role }) => role === 'review') ?? [];

export async function runScenario(c) {
  await startOptedTrial(c);
  let frozen;
  const reviewed = await c.wait(
    'the judge, two fix rounds and their re-reviews complete',
    async (run) => {
      await c.answer(run, reviewsOf(run).length < 3);
      const held = run.decisions.find((decision) => !decision.resolvedAt);
      assert.ok(!held, `the unattended trial stopped for a person: ${held?.description}`);
      if (reviewsOf(run).length) frozen ??= run.engineState.evalExperiment.blind.firstOutput;
      return run.steps.find(({ name }) => name === 'review')?.status === 'done';
    },
    300_000,
  );
  const review = reviewed.steps.find(({ name }) => name === 'review').outputs;
  assert.equal(review.verdict, 'pass', JSON.stringify(review));
  assert.equal(review.retryCount, 2);
  assert.equal(review.maxRetries, 2);
  assert.deepEqual(
    review.attempts.map(({ verdict }) => verdict),
    ['issues', 'issues', 'pass'],
  );
  assert.equal(reviewsOf(reviewed).length, 3, 'one judge and two re-reviews');
  const { firstOutput, fixTurn } = reviewed.engineState.evalExperiment.blind;
  assert.deepEqual(firstOutput, frozen, 'the first output did not move');
  assert.ok(fixTurn.finalOutput, fixTurn.reason);
  assert.notEqual(fixTurn.finalOutput.headSha, firstOutput.headSha);
  assert.notEqual(fixTurn.finalOutput.diffSha256, firstOutput.diffSha256);

  const done = await c.wait('the trial package finalizes', (run) => run.status === 'done');
  const { packagePath: trialPackage } = done.engineState.evalExperiment;
  const files = (name) => readFile(path.join(path.dirname(trialPackage), name), 'utf8');
  const packaged = JSON.parse(await readFile(trialPackage, 'utf8'));
  assert.equal(packaged.status, 'final');
  assert.equal(packaged.diff.headSha, firstOutput.headSha, 'the scored diff is the first output');
  assert.equal(packaged.fixTurn.verdict, 'pass');
  assert.equal(packaged.fixTurn.finalOutput.headSha, fixTurn.finalOutput.headSha);
  assert.equal(sha256(await files('first-output.diff')), firstOutput.diffSha256);
  assert.equal(sha256(await files('final-output.diff')), fixTurn.finalOutput.diffSha256);
  const receipt = JSON.parse(await files('first-output-judge.json'));
  assert.equal(receipt.result.verdict, 'issues', 'the first verdict stays the judge receipt');
  const brief = await readFile(done.taskFile, 'utf8');
  assert.ok(brief.includes('This run is an isolated blind eval task.'));
  await writeFile(path.join(c.dir, 'package.json'), JSON.stringify(packaged, null, 2));
}
