import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { type EvalExperimentManifest, runDisplayTitle, runOwnTitle } from '@farmslot/protocol';

import { farmslotRoot } from '../../core/config.js';
import { proofInputFixture } from '../../evals/first-output.test-support.js';
import {
  computeExperimentKey,
  readEvalExperimentManifest,
  sha256Text,
  writeEvalExperimentManifest,
  writeResultPackageManifest,
} from '../../evals/package-store.js';
import { admitProofQa } from '../../evals/proof-profile.js';
import { effectiveProofCommits } from '../../evals/proof-scrubbed-commits.js';
import { makeEvalResultPackage } from '../../run-engine/test-fixtures.js';
import { deleteRun, getRun, updateRun } from '../../runs/store.js';
import { evalTrialStart } from '../eval.js';

test('proof trial creation admits QA and retains the supplied implementation for prepare', async (t) => {
  const project = `proof-start-${process.pid}-farm`;
  const projectRoot = path.join(farmslotRoot(), 'projects', project);
  const root = await mkdtemp(path.join(os.tmpdir(), 'proof-trial-start-'));
  const previousDisableEngine = process.env.FARMSLOT_DISABLE_RUN_ENGINE_START;
  const runIds: string[] = [];
  t.after(async () => {
    if (previousDisableEngine === undefined) delete process.env.FARMSLOT_DISABLE_RUN_ENGINE_START;
    else process.env.FARMSLOT_DISABLE_RUN_ENGINE_START = previousDisableEngine;
    for (const runId of runIds.filter((id) => getRun(id))) {
      updateRun(runId, { status: 'cancelled' });
      await deleteRun(runId);
    }
    await rm(projectRoot, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(path.join(projectRoot, 'templates/worker'), { recursive: true });
  await writeFile(
    path.join(projectRoot, 'project.json'),
    JSON.stringify({
      name: project,
      qa: { profiles: [{ id: 'pr', title: 'PR QA', template_id: 'qa/default' }] },
      recipe: { adapter: 'headless', libraries: [{ name: 'core', owner: 'core', source: root }] },
      execution_templates: { sources: [] },
    }),
  );
  await writeFile(
    path.join(projectRoot, 'templates/worker/qa.md'),
    '---\nid: qa/default\nflow: qa\nplatforms: [cli]\n---\n\n# QA\n\n- [ ] Record observed proof.\n',
  );
  const diff =
    'diff --git a/src/value.ts b/src/value.ts\n--- a/src/value.ts\n+++ b/src/value.ts\n@@ -1 +1 @@\n-old\n+fixed\n';
  const proof = {
    ...proofInputFixture(),
    ...(await admitProofQa({
      project,
      taskProfile: 'proof',
      source: { kind: 'git-ref', ref: 'main' },
      qaProfileId: 'pr',
    })),
  };
  proof.source.diffSha256 = sha256Text(diff);
  const artifacts = path.join(root, 'artifacts');
  await mkdir(artifacts);
  await writeFile(path.join(artifacts, 'reference.diff'), diff);
  const referencePackagePath = path.join(artifacts, 'reference.json');
  const reference = await writeResultPackageManifest(
    referencePackagePath,
    makeEvalResultPackage({
      project,
      taskProfile: 'proof',
      role: 'reference',
      proof,
      source: {
        kind: 'merged-pr',
        repo: 'owner/repo',
        prNumber: 1,
        mergeCommitSha: proof.source.headSha,
      },
      diff: {
        source: 'artifact',
        available: true,
        files: 1,
        additions: 1,
        deletions: 1,
        kind: 'contribution',
        baseSha: proof.source.baseSha,
        headSha: proof.source.headSha,
        artifactPath: 'artifacts/reference.diff',
      },
    }),
  );
  const objectiveHash = sha256Text('Observe the supplied behavior');
  const experimentKey = computeExperimentKey({
    project,
    source: reference.source,
    taskProfile: 'proof',
    proof,
    objectiveHash,
    rubricId: 'eval-default',
    rubricVersion: '1',
  });
  const manifest: EvalExperimentManifest = {
    version: 1,
    kind: 'eval-experiment',
    experimentId: 'proof-start',
    experimentKey,
    createdAt: '2026-11-08T00:00:00.000Z',
    updatedAt: '2026-11-08T00:00:00.000Z',
    project,
    familyId: `proof-family-${process.pid}`,
    case: {
      caseId: 'supplied-change',
      taskProfile: 'proof',
      source: reference.source,
      proof,
      objectiveHash,
      problemStatement: 'Observe the supplied behavior',
      referencePackageId: reference.packageId,
      referencePackageHash: reference.packageHash,
      referencePackagePath,
    },
    rubric: {
      taskProfile: 'proof',
      rubricId: 'eval-default',
      rubricVersion: '1',
      requiredEvidence: [],
    },
    candidateStrategies: [],
    trials: [],
    missingData: [],
  };
  const experimentManifestPath = path.join(artifacts, 'experiment-manifest.json');
  await writeEvalExperimentManifest(experimentManifestPath, manifest);
  process.env.FARMSLOT_DISABLE_RUN_ENGINE_START = '1';
  // A proof trial observes the frozen QA admission, so it refuses a Skills override or ref.
  for (const skills of [{ skillsSourceOverride: root }, { skillsRef: 'main' }]) {
    await assert.rejects(
      () =>
        evalTrialStart(
          { project, experimentManifestPath, axes: {}, runner: 'codex', ...skills },
          () => {},
        ),
      /^Error: Proof trials cannot override the Skills source\.$/,
    );
  }
  // Recipes are what a proof trial makes. The refusal comes before any run or trial is recorded.
  await assert.rejects(
    () =>
      evalTrialStart(
        { project, experimentManifestPath, axes: {}, runner: 'codex', recipeLibraries: [] },
        () => {},
      ),
    /recipeLibraries \[\] needs a dev or fix-bug trial: recipes are the only output of a proof trial.*name at least one/,
  );
  assert.deepEqual((await readEvalExperimentManifest(experimentManifestPath)).trials, []);
  const result = await evalTrialStart(
    {
      project,
      experimentManifestPath,
      axes: {},
      runner: 'codex',
      model: 'gpt-6.1-sol',
      transport: 'tmux',
    },
    () => {},
    {
      afterCreateSync: (run) => {
        runIds.push(run.id);
      },
    },
  );
  assert.ok(result.run);
  assert.equal(result.run.flowType, 'qa');
  assert.equal(result.run.summary, 'Observe the supplied behavior');
  assert.equal(
    result.run.startRef,
    null,
    'QA source is frozen internally rather than a caller comparison startRef',
  );
  const effective = effectiveProofCommits(proof);
  assert.deepEqual(result.run.qaSource, effective);
  assert.equal(result.run.engineState?.evalExperiment?.blind?.baseSha, effective.headSha);
  assert.equal(result.candidatePackage.productRef?.requestedRef, proof.source.headSha);
  assert.deepEqual(result.run.qa, proof.qa);
  assert.equal(result.run.lane, 'comparison');
  assert.equal(result.run.completionPolicy, 'artifact-only');

  updateRun(result.run.id, { status: 'cancelled' });
  const untitledManifestPath = path.join(artifacts, 'untitled-manifest.json');
  await writeEvalExperimentManifest(untitledManifestPath, {
    ...manifest,
    case: { ...manifest.case, problemStatement: '# Task:\n\nObserve the supplied behavior' },
  });
  const untitled = await evalTrialStart(
    {
      project,
      experimentManifestPath: untitledManifestPath,
      axes: {},
      runner: 'codex',
      model: 'gpt-6.1-sol',
      transport: 'tmux',
      recipeLibraries: ['core'],
    },
    () => {},
    { afterCreateSync: (run) => runIds.push(run.id) },
  );
  assert.deepEqual(untitled.candidatePackage.recipeLibraries?.requested, ['core']);
  assert.ok(untitled.run?.ticketData?.title, 'the worker title stays nonempty');
  assert.match(
    runOwnTitle(untitled.run, 120, 'summary').title,
    /^QA eval replay [0-9a-f]{8} for proof-start$/,
  );
  assert.equal(
    runDisplayTitle(untitled.run, 120, 'summary').title,
    'Observe the supplied behavior',
    'operators read what the trial asks for',
  );
});
