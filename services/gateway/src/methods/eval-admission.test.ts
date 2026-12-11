import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

import type { EvalExperimentManifest, Run, RunCreateParams } from '@farmslot/protocol';

import { writeEvalExperimentManifest, writeResultPackageManifest } from '../evals/package-store.js';
import { makeEvalResultPackage, makeRun } from '../run-engine/test-fixtures.js';

import type { runCreate } from './run.js';

let created: Run | undefined;
let archived: Run[] = [];
const requests: RunCreateParams[] = [];
const store = await import('../runs/store.js');
mock.module('../runs/store.js', {
  namedExports: {
    ...store,
    getRun: () => created,
    getArchivedRuns: async () => archived,
    updateRun: (_id: string, patch: Partial<Run>) => {
      assert(created);
      return (created = { ...created, ...patch });
    },
  },
});
// Clock skew applied at the pre-create boundary, so a deadline test cannot pass earlier.
let createSkewMs = 0;
const create: typeof runCreate = async (params, _emit, options) => {
  // Like runCreate: awaits come first, then the synchronous pre-create guard.
  if (createSkewMs) {
    const now = Date.now();
    mock.method(Date, 'now', () => now + createSkewMs);
  }
  try {
    options?.beforeCreate?.();
  } finally {
    if (createSkewMs) mock.restoreAll();
  }
  requests.push(params);
  created = makeRun({
    id: 'admission-fixture',
    prNumber: undefined,
    flowType: params.flowType,
    project: params.project,
    familyId: params.familyId,
    ticketOrPr: params.ticketOrPr,
    branch: params.branch,
    mode: params.mode,
    lane: params.lane,
    completionPolicy: params.completionPolicy,
    engineState: params.engineState,
    ticketData: params.ticketData,
    startRef: params.startRef
      ? { requestedRef: params.startRef, source: params.startRefSource ?? { kind: 'manual' } }
      : undefined,
  });
  options?.afterCreateSync?.(created);
  return { run: created };
};
const methods = await import('./run.js');
mock.module('./run.js', { namedExports: { ...methods, runCreate: create } });
const admissionOwner: string = './eval.js?normal-slot-admission-test';
const { evalTrialStart }: typeof import('./eval.js') = await import(admissionOwner);

test('new before-fix admission keeps neutral identity, frozen base and candidate hash without a capsule', async (t) => {
  const previous = process.env.FARMSLOT_DISABLE_RUN_ENGINE_START;
  process.env.FARMSLOT_DISABLE_RUN_ENGINE_START = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.FARMSLOT_DISABLE_RUN_ENGINE_START;
    else process.env.FARMSLOT_DISABLE_RUN_ENGINE_START = previous;
  });
  const root = await mkdtemp(path.join(tmpdir(), 'eval-normal-admission-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const baseSha = 'a'.repeat(40),
    headSha = 'b'.repeat(40);
  const diff =
    'diff --git a/value.ts b/value.ts\n--- a/value.ts\n+++ b/value.ts\n@@ -1 +1 @@\n-old\n+fixed\n';
  await writeFile(path.join(root, 'reference.diff'), diff);
  const referencePackagePath = path.join(root, 'reference.json');
  const reference = await writeResultPackageManifest(
    referencePackagePath,
    makeEvalResultPackage({
      project: 'farmslot-farm',
      role: 'reference',
      taskProfile: 'fix-bug',
      source: { kind: 'git-ref', repository: 'owner/repo', ref: headSha, baseSha },
      baseline: { source: 'local-git', baseSha, capturedAt: 'now' },
      head: { source: 'local-git', headSha, capturedAt: 'now' },
      diff: {
        source: 'artifact',
        available: true,
        kind: 'contribution',
        baseSha,
        headSha,
        files: 1,
        additions: 1,
        deletions: 1,
        artifactPath: 'reference.diff',
      },
    }),
  );
  const manifest: EvalExperimentManifest = {
    version: 1,
    kind: 'eval-experiment',
    experimentId: 'normal-admission',
    experimentKey: 'normal-admission',
    createdAt: 'now',
    updatedAt: 'now',
    project: 'farmslot-farm',
    familyId: 'admission-family',
    case: {
      caseId: 'case',
      source: reference.source,
      taskProfile: 'fix-bug',
      objectiveHash: 'objective',
      problemStatement: 'Fix the value.\n\n## Acceptance criteria\n- The value is correct.',
      referencePackageId: reference.packageId,
      referencePackageHash: reference.packageHash,
      referencePackagePath,
    },
    rubric: {
      taskProfile: 'fix-bug',
      rubricId: 'default',
      rubricVersion: '1',
      requiredEvidence: [],
    },
    candidateStrategies: [],
    trials: [],
    missingData: [],
  };
  const experimentManifestPath = path.join(root, 'artifacts', 'experiment.json');
  await writeEvalExperimentManifest(experimentManifestPath, manifest);
  const content = '# Trial candidate\n\n- [ ] Fix the value.\n';
  const candidateTemplatePath = path.join(root, 'candidate.md');
  await writeFile(candidateTemplatePath, content);
  const result = await evalTrialStart(
    {
      project: 'farmslot-farm',
      experimentManifestPath,
      axes: {},
      candidateTemplatePath,
      review: false,
    },
    () => {},
  );
  assert.equal(requests.length, 1, 'run creation is a recorded boundary, not a dispatched run');
  const request = requests[0];
  assert.equal(request.engineState?.evalExperiment?.blind?.executionPolicy, 'normal-slot');
  assert.equal(request.engineState?.evalExperiment?.blind?.isolation, undefined);
  assert.match(request.ticketOrPr, /^EVAL-/);
  assert.equal(request.mode, 'autonomous');
  assert.equal(request.startRef, baseSha);
  assert.equal(request.completionPolicy, 'artifact-only');
  assert.deepEqual(request.ticketData?.acceptanceCriteria, ['The value is correct.']);
  const hash = createHash('sha256').update(content).digest('hex');
  assert.equal(result.candidatePackage.axes.template?.hash, hash);
  const snapshot = request.engineState?.evalExperiment?.candidateTemplate?.path;
  assert(snapshot);
  assert.equal(await readFile(snapshot, 'utf8'), content);
});

async function mergedPrExperiment(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(path.join(tmpdir(), 'eval-capsule-admission-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const baseSha = 'c'.repeat(40),
    headSha = 'd'.repeat(40),
    mergeCommitSha = 'e'.repeat(40);
  await writeFile(
    path.join(root, 'reference.diff'),
    'diff --git a/value.ts b/value.ts\n--- a/value.ts\n+++ b/value.ts\n@@ -1 +1 @@\n-old\n+fixed\n',
  );
  const referencePackagePath = path.join(root, 'reference.json');
  const reference = await writeResultPackageManifest(
    referencePackagePath,
    makeEvalResultPackage({
      project: 'farmslot-farm',
      role: 'reference',
      taskProfile: 'fix-bug',
      source: {
        kind: 'merged-pr',
        repo: 'owner/repo',
        prNumber: 7,
        baseSha,
        headSha,
        mergeCommitSha,
      },
      diff: {
        source: 'artifact',
        available: true,
        kind: 'contribution',
        baseSha,
        headSha,
        files: 1,
        additions: 1,
        deletions: 1,
        artifactPath: 'reference.diff',
      },
    }),
  );
  const experimentManifestPath = path.join(root, 'artifacts', 'experiment.json');
  await writeEvalExperimentManifest(experimentManifestPath, {
    version: 1,
    kind: 'eval-experiment',
    experimentId: 'capsule-admission',
    experimentKey: 'capsule-admission',
    createdAt: 'now',
    updatedAt: 'now',
    project: 'farmslot-farm',
    familyId: 'capsule-family',
    case: {
      caseId: 'case',
      source: reference.source,
      taskProfile: 'fix-bug',
      objectiveHash: 'objective',
      problemStatement: 'Fix the value.\n\n## Acceptance criteria\n- The value is correct.',
      referencePackageId: reference.packageId,
      referencePackageHash: reference.packageHash,
      referencePackagePath,
    },
    rubric: {
      taskProfile: 'fix-bug',
      rubricId: 'default',
      rubricVersion: '1',
      requiredEvidence: [],
    },
    candidateStrategies: [],
    trials: [],
    missingData: [],
  });
  return { experimentManifestPath, baseSha, headSha, mergeCommitSha };
}

const trialParams = (experimentManifestPath: string) => ({
  project: 'farmslot-farm',
  experimentManifestPath,
  axes: {},
  review: false as const,
});

test('a merged-PR fix-bug trial defaults to the blind capsule at its base without merge refs', async (t) => {
  const { experimentManifestPath, baseSha, headSha, mergeCommitSha } = await mergedPrExperiment(t);
  const before = requests.length;
  await evalTrialStart(trialParams(experimentManifestPath), () => {});
  const blind = requests[before]?.engineState?.evalExperiment?.blind;
  assert(blind);
  assert.equal(blind.executionPolicy, undefined, 'absent policy is the capsule');
  assert.equal(blind.exposed, undefined);
  assert.equal(blind.baseSha, baseSha);
  assert.deepEqual(blind.referenceCommits.sort(), [headSha, mergeCommitSha].sort());
});

test('an exposed merged-PR trial runs on a normal slot, recorded on run and trial', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  const before = requests.length;
  const result = await evalTrialStart(
    { ...trialParams(experimentManifestPath), isolation: 'exposed' },
    () => {},
  );
  const blind = requests[before]?.engineState?.evalExperiment?.blind;
  assert.equal(blind?.executionPolicy, 'normal-slot');
  assert.equal(blind?.exposed, true);
  assert.equal(result.experimentManifest.trials.at(-1)?.exposed, true);
  await assert.rejects(
    evalTrialStart({ ...trialParams(experimentManifestPath), isolation: 'capsule' }, () => {}),
    /conflicts with retained trial/,
  );
});

test('a capsule trial that cannot get the capsule refuses to start instead of using a normal slot', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  const before = requests.length;
  await assert.rejects(
    evalTrialStart({ ...trialParams(experimentManifestPath), transport: 'native' }, () => {}),
    (error: Error & { code?: string }) =>
      error.code === 'EVAL_CAPSULE_UNAVAILABLE' && /isolation: "exposed"/.test(error.message),
  );
  assert.equal(requests.length, before, 'no run is created');
});

test('eval.trial.start past its deadline creates no run and records no trial', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  const before = requests.length;
  createSkewMs = 61_000;
  t.after(() => (createSkewMs = 0));
  await assert.rejects(
    evalTrialStart(trialParams(experimentManifestPath), () => {}, {
      caller: { deadlineMs: 60_000, connected: () => true },
    }),
    (error: Error & { code?: string }) =>
      error.code === 'EVAL_TRIAL_START_TIMEOUT' && /no run was created/.test(error.message),
  );
  assert.equal(requests.length, before);
  const manifest: EvalExperimentManifest = JSON.parse(
    await readFile(experimentManifestPath, 'utf8'),
  );
  assert.deepEqual(manifest.trials, []);
});

test('a caller that disconnected before creation leaves no run behind', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  const before = requests.length;
  await assert.rejects(
    evalTrialStart(trialParams(experimentManifestPath), () => {}, {
      caller: { deadlineMs: 60_000, connected: () => false },
    }),
    (error: Error & { code?: string }) => error.code === 'EVAL_TRIAL_START_CALLER_GONE',
  );
  assert.equal(requests.length, before);
});

test('an idempotent capsule request refuses a retained normal-slot trial', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  await evalTrialStart({ ...trialParams(experimentManifestPath), trialId: 'retained' }, () => {});
  // The retained run predates the capsule default (Amendment 6 normal-slot provenance).
  assert(created?.engineState?.evalExperiment?.blind);
  created.engineState.evalExperiment.blind.executionPolicy = 'normal-slot';
  await assert.rejects(
    evalTrialStart(
      { ...trialParams(experimentManifestPath), trialId: 'retained', isolation: 'capsule' },
      () => {},
    ),
    /conflicts with retained trial/,
  );
});

test('a capsule request against an archived trial reads the archived policy, refusing when unknown', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  const params = { ...trialParams(experimentManifestPath), trialId: 'archived' };
  await evalTrialStart(params, () => {});
  const run = created;
  assert(run?.engineState?.evalExperiment?.blind);
  t.after(() => (archived = []));
  // Retention archived the run: the live store no longer holds it.
  created = undefined;
  await assert.rejects(
    evalTrialStart({ ...params, isolation: 'capsule' }, () => {}),
    /conflicts with retained trial/,
  );
  archived = [run];
  assert.equal((await evalTrialStart({ ...params, isolation: 'capsule' }, () => {})).deduped, true);
  run.engineState.evalExperiment.blind.executionPolicy = 'normal-slot';
  await assert.rejects(
    evalTrialStart({ ...params, isolation: 'capsule' }, () => {}),
    /conflicts with retained trial/,
  );
});

test('an idempotent start still validates its isolation value', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  const params = { ...trialParams(experimentManifestPath), trialId: 'validated' };
  await evalTrialStart(params, () => {});
  const invalid = { ...params, isolation: 'sealed' };
  await assert.rejects(
    // @ts-expect-error -- 'sealed' is not an isolation choice; the gateway must reject it on retry.
    evalTrialStart(invalid, () => {}),
    /isolation must be capsule or exposed/,
  );
});

test('a harness profile that selects a native-only runner cannot take the capsule', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  const before = requests.length;
  await assert.rejects(
    evalTrialStart(
      { ...trialParams(experimentManifestPath), harnessProfile: 'claude-acp' },
      () => {},
    ),
    (error: Error & { code?: string }) => error.code === 'EVAL_CAPSULE_UNAVAILABLE',
  );
  assert.equal(requests.length, before, 'no run is created');
});
