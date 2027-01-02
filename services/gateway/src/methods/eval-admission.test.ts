import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';

import type {
  EvalExperimentManifest,
  EvalTrialStartParams,
  Run,
  RunCreateParams,
} from '@farmslot/protocol';

import {
  readEvalExperimentManifest,
  writeEvalExperimentManifest,
  writeResultPackageManifest,
} from '../evals/package-store.js';
import {
  reclaimReviewWorkspaceStorage,
  useReviewWorkspaceStorage,
} from '../review-workspaces/storage-use.js';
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
    getRunWithArchived: async (id: string) => created ?? archived.find((run) => run.id === id),
    updateRun: (_id: string, patch: Partial<Run>) => {
      assert(created);
      return (created = { ...created, ...patch });
    },
  },
});
// Holds admission after the experiment is read and before any candidate write, once.
let stallAdmission: (() => Promise<void>) | undefined;
const diffArtifacts = await import('../run-engine/diff-artifacts.js');
mock.module('../run-engine/diff-artifacts.js', {
  namedExports: {
    ...diffArtifacts,
    resolveProjectSourceDiffFilter: async (project: string) => {
      const stall = stallAdmission;
      stallAdmission = undefined;
      await stall?.();
      return diffArtifacts.resolveProjectSourceDiffFilter(project);
    },
  },
});
// Clock skew applied at the pre-create boundary, so a deadline test cannot pass earlier.
let createSkewMs = 0;
// Like runCreate: the storage fence and other awaits come first, then the synchronous guard.
// Notified as a start reaches run creation, before the storage fence arms its wait.
let onCreate: (() => void) | undefined;
const create: typeof runCreate = (params, _emit, options) => {
  onCreate?.();
  return useReviewWorkspaceStorage(
    async () => createFixture(params, options),
    options?.storageWaitMs,
  );
};
const createFixture = (
  params: Parameters<typeof runCreate>[0],
  options: Parameters<typeof runCreate>[2],
): Awaited<ReturnType<typeof runCreate>> => {
  const now = Date.now();
  const skewed = createSkewMs ? mock.method(Date, 'now', () => now + createSkewMs) : undefined;
  try {
    options?.beforeCreate?.();
  } finally {
    skewed?.mock.restore();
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

async function mergedPrExperiment(
  t: { after: (fn: () => Promise<void>) => void },
  {
    taskProfile = 'fix-bug',
    problemStatement = 'Fix the value.\n\n## Acceptance criteria\n- The value is correct.',
  }: { taskProfile?: 'fix-bug' | 'dev'; problemStatement?: string } = {},
) {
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
      taskProfile,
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
      taskProfile,
      objectiveHash: 'objective',
      problemStatement,
      referencePackageId: reference.packageId,
      referencePackageHash: reference.packageHash,
      referencePackagePath,
    },
    rubric: {
      taskProfile,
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

for (const [taskProfile, fallback] of [
  ['dev', /^Dev eval replay [0-9a-f]{8} for capsule-admission$/],
  ['fix-bug', /^Bugfix eval replay [0-9a-f]{8} for capsule-admission$/],
] as const) {
  test(`a ${taskProfile} trial is summarized by its clean problem title`, async (t) => {
    const titled = await mergedPrExperiment(t, {
      taskProfile,
      problemStatement: '# Task: Keep `value` rows sorted\n\nThe rows are unsorted.',
    });
    const { run } = await evalTrialStart(trialParams(titled.experimentManifestPath), () => {});
    assert(run);
    assert.equal(run.flowType, taskProfile);
    assert.equal(run.summary, 'Keep value rows sorted');

    const untitled = await mergedPrExperiment(t, {
      taskProfile,
      problemStatement: '# Task:\n\nThe rows are unsorted.',
    });
    const replay = await evalTrialStart(trialParams(untitled.experimentManifestPath), () => {});
    assert.match(replay.run?.summary ?? '', fallback);
  });
}

test('a merged-PR fix-bug trial defaults to the blind capsule at its base without merge refs', async (t) => {
  const { experimentManifestPath, baseSha, headSha, mergeCommitSha } = await mergedPrExperiment(t);
  const before = requests.length;
  await evalTrialStart({ ...trialParams(experimentManifestPath), runner: 'codex' }, () => {});
  const blind = requests[before]?.engineState?.evalExperiment?.blind;
  assert(blind);
  assert.equal(blind.executionPolicy, undefined, 'absent policy is the capsule');
  assert.equal(blind.exposed, undefined);
  assert.equal(requests[before]?.transport, 'native', 'omitted transport is native');
  assert.equal(blind.baseSha, baseSha);
  assert.deepEqual(blind.referenceCommits.sort(), [headSha, mergeCommitSha].sort());
});

test('an exposed merged-PR trial runs on a normal slot, recorded on run and trial', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  const before = requests.length;
  const result = await evalTrialStart(
    { ...trialParams(experimentManifestPath), runner: 'codex', isolation: 'exposed' },
    () => {},
  );
  const blind = requests[before]?.engineState?.evalExperiment?.blind;
  assert.equal(blind?.executionPolicy, 'normal-slot');
  assert.equal(blind?.exposed, true);
  assert.equal(requests[before]?.transport, 'native');
  assert.equal(result.experimentManifest.trials.at(-1)?.exposed, true);
  await assert.rejects(
    evalTrialStart(
      { ...trialParams(experimentManifestPath), runner: 'codex', isolation: 'capsule' },
      () => {},
    ),
    /conflicts with retained trial/,
  );
});

test('an explicit tmux merged-PR trial runs in tmux in the capsule', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  const before = requests.length;
  const { candidatePackage } = await evalTrialStart(
    { ...trialParams(experimentManifestPath), runner: 'codex', transport: 'tmux' },
    () => {},
  );
  assert.equal(requests[before]?.transport, 'tmux');
  assert.equal(candidatePackage.axes.transport, undefined);
  assert.ok(requests[before]?.engineState?.evalExperiment?.blind);
});

test('a native merged-PR trial runs in the capsule', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  const before = requests.length;
  await evalTrialStart({ ...trialParams(experimentManifestPath), transport: 'native' }, () => {});
  const request = requests[before];
  assert.equal(request?.transport, 'native');
  const blind = request?.engineState?.evalExperiment?.blind;
  assert.ok(blind);
  assert.equal(blind.executionPolicy, undefined, 'the capsule policy');
  assert.equal(blind.exposed, undefined);
});

test('a capsule trial that cannot get the capsule refuses to start instead of using a normal slot', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  const before = requests.length;
  await assert.rejects(
    evalTrialStart(
      {
        ...trialParams(experimentManifestPath),
        transport: 'native',
        nativeProfile: {
          executionNodeId: 'local',
          runner: 'claude',
          profileId: 'work',
          accountContextId: '11111111-1111-4111-8111-111111111111',
        },
      },
      () => {},
    ),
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

test('a harness profile that selects a native-only runner takes the capsule', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  const { makeNativeOnly } = await import('../runners/native-only-runner.test-support.js');
  makeNativeOnly(t, 'grok');
  const before = requests.length;
  await evalTrialStart(
    { ...trialParams(experimentManifestPath), harnessProfile: 'grok-official' },
    () => {},
  );
  const blind = requests[before]?.engineState?.evalExperiment?.blind;
  assert.ok(blind);
  assert.equal(blind.executionPolicy, undefined);
});

test('a trial run takes its transport from the runner it executes, not from its axes', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  const { makeNativeOnly } = await import('../runners/native-only-runner.test-support.js');
  makeNativeOnly(t, 'grok');
  const start = async (extra: Partial<EvalTrialStartParams>) => {
    await evalTrialStart({ ...trialParams(experimentManifestPath), ...extra }, () => {});
    return requests.at(-1)?.transport;
  };
  assert.equal(
    await start({
      trialId: 'axis',
      runner: 'claude',
      transport: 'tmux',
      axes: { runner: { name: 'grok' } },
    }),
    'tmux',
    'claude may run in tmux whatever its axis names',
  );
  assert.equal(
    await start({
      trialId: 'harness',
      isolation: 'exposed',
      harnessProfile: 'grok-official',
      runner: undefined,
      axes: {},
    }),
    'native',
    'a harness runner counts when the caller names none',
  );
  assert.equal(await start({ trialId: 'unnamed' }), 'tmux', 'a slot may pick a terminal runner');
});

test('postFreezeDebrief is stored on the trial without changing its candidate identity', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  const start = (trialId: string, extra: Partial<EvalTrialStartParams> = {}) =>
    evalTrialStart({ ...trialParams(experimentManifestPath), trialId, ...extra }, () => {});
  const fingerprints = new Set<string>();
  // The store fixture holds one run, so each trial is retried before the next one starts.
  for (const [trialId, requested, debriefed] of [
    ['default', undefined, true],
    ['on', true, true],
    ['off', false, false],
  ] as const) {
    const started = await start(trialId, { postFreezeDebrief: requested });
    fingerprints.add(started.candidateStrategyFingerprint);
    const stored = requests.at(-1)?.engineState?.evalExperiment?.postFreezeDebrief;
    assert.equal(stored, debriefed || undefined, trialId);
    assert.equal((await start(trialId)).deduped, true, 'an unset option keeps what was started');
    assert.equal((await start(trialId, { postFreezeDebrief: debriefed })).deduped, true);
    await assert.rejects(
      start(trialId, { postFreezeDebrief: !debriefed }),
      /conflicts with retained trial/u,
    );
  }
  assert.equal(fingerprints.size, 1);
  const invalid = { ...trialParams(experimentManifestPath) };
  Object.assign(invalid, { postFreezeDebrief: 'yes' });
  await assert.rejects(
    evalTrialStart(invalid, () => {}),
    /postFreezeDebrief must be a boolean/u,
  );
});

test('reviewMaxRetries opts one trial in to fix rounds and is off by default', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  const start = async (trialId: string, extra: Partial<EvalTrialStartParams> = {}) =>
    evalTrialStart(
      // The shared params skip the judge, which leaves nothing to fix.
      { ...trialParams(experimentManifestPath), review: undefined, trialId, ...extra },
      () => {},
    );
  const stored = () => requests.at(-1)?.engineState?.evalExperiment?.reviewMaxRetries;
  const trialOf = (result: Awaited<ReturnType<typeof start>>) =>
    result.experimentManifest.trials.find(({ trialId }) => trialId === result.trialId);

  const plain = await start('no-fix');
  assert.equal(stored(), undefined);
  assert.equal(trialOf(plain)?.reviewMaxRetries, undefined);
  await start('explicit-no-fix', { reviewMaxRetries: 0 });
  assert.equal(stored(), undefined);
  const opted = await start('one-fix', { reviewMaxRetries: 1 });
  assert.equal(stored(), 1);
  assert.equal(trialOf(opted)?.reviewMaxRetries, 1);
  assert.equal(opted.candidateStrategyFingerprint, plain.candidateStrategyFingerprint);

  for (const reviewMaxRetries of [2, 5]) {
    const many = await start(`fix-${reviewMaxRetries}`, { reviewMaxRetries });
    assert.equal(stored(), reviewMaxRetries);
    assert.equal(trialOf(many)?.reviewMaxRetries, reviewMaxRetries);
  }

  // A retained trial keeps its budget: omitting it is fine, asking for another one is not.
  assert.equal((await start('one-fix')).deduped, true);
  assert.equal((await start('one-fix', { reviewMaxRetries: 1 })).deduped, true);
  assert.equal((await start('no-fix', { reviewMaxRetries: 0 })).deduped, true);
  await assert.rejects(start('one-fix', { reviewMaxRetries: 0 }), /conflicts with retained/u);
  await assert.rejects(start('no-fix', { reviewMaxRetries: 1 }), /conflicts with retained/u);
  await assert.rejects(start('fix-2', { reviewMaxRetries: 3 }), /conflicts with retained/u);
  await assert.rejects(
    start('no-judge', { review: false, reviewMaxRetries: 2 }),
    /review:false cannot be combined with reviewMaxRetries/u,
  );
  for (const value of [-1, 6, 1.5, true, '2', null]) {
    const invalid = { ...trialParams(experimentManifestPath) };
    Object.assign(invalid, { review: undefined, reviewMaxRetries: value });
    await assert.rejects(
      async () => evalTrialStart(invalid, () => {}),
      /reviewMaxRetries must be an integer from 0 to 5/u,
    );
  }
});

test('trials of one experiment started together are all recorded', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  const trialIds = ['one', 'two', 'three'];
  const started = await Promise.all(
    trialIds.map((trialId) =>
      evalTrialStart({ ...trialParams(experimentManifestPath), trialId }, () => {}),
    ),
  );
  const { trials } = await readEvalExperimentManifest(experimentManifestPath);
  assert.deepEqual(
    trials.map((trial) => trial.trialId).sort(),
    started.map((result) => result.trialId).sort(),
  );
  assert.equal(trials.length, trialIds.length);
});

test('a start abandoned before its writes cannot overwrite the retry that finished first', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  const params = { ...trialParams(experimentManifestPath), trialId: 'raced' };
  let resume!: () => void;
  let reached!: () => void;
  const stalled = new Promise<void>((resolve) => (reached = resolve));
  stallAdmission = () => {
    reached();
    return new Promise<void>((resolve) => (resume = resolve));
  };
  let connected = true;
  const before = requests.length;
  const abandoned = evalTrialStart(params, () => {}, {
    caller: { deadlineMs: 60_000, connected: () => connected },
  });
  await stalled;
  // The caller gave up while admission stalled; its retry creates and records the trial.
  connected = false;
  const retry = await evalTrialStart(params, () => {});
  resume();
  await assert.rejects(
    abandoned,
    (error: Error & { code?: string }) => error.code === 'EVAL_TRIAL_START_CALLER_GONE',
  );
  assert.equal(requests.length, before + 1);
  const recorded = retry.experimentManifest.trials.find((trial) => trial.trialId === retry.trialId);
  const candidate = JSON.parse(await readFile(retry.candidatePackagePath, 'utf8'));
  assert.equal(candidate.runId, retry.run?.id);
  assert.equal(candidate.packageHash, recorded?.packageHash);
});

test('a retry that waited behind a finished start returns its run and keeps its package', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  const params = { ...trialParams(experimentManifestPath), trialId: 'queued' };
  let resume!: () => void;
  let reached!: () => void;
  const stalled = new Promise<void>((resolve) => (reached = resolve));
  stallAdmission = () => {
    reached();
    return new Promise<void>((resolve) => (resume = resolve));
  };
  const before = requests.length;
  // The retry read the experiment before the trial was recorded, then stalls before its writes.
  const retry = evalTrialStart(params, () => {}, {
    caller: { deadlineMs: 60_000, connected: () => true },
  });
  await stalled;
  const first = await evalTrialStart(params, () => {});
  resume();
  const retried = await retry;
  assert.equal(retried.deduped, true);
  assert.equal(retried.run?.id, first.run?.id);
  assert.equal(requests.length, before + 1);
  const recorded = first.experimentManifest.trials.find((trial) => trial.trialId === first.trialId);
  const candidate = JSON.parse(await readFile(first.candidatePackagePath, 'utf8'));
  assert.equal(candidate.runId, first.run?.id);
  assert.equal(candidate.packageHash, recorded?.packageHash);
});

test('a storage reclamation held through admission answers STORAGE_RECLAMATION_PENDING', async (t) => {
  const { experimentManifestPath } = await mergedPrExperiment(t);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const reclaim = reclaimReviewWorkspaceStorage(async () => {
    await held;
    return [];
  });
  t.after(async () => {
    onCreate = undefined;
    release();
    await reclaim;
  });
  let atFence!: () => void;
  const fenced = new Promise<void>((resolve) => (atFence = resolve));
  onCreate = atFence;
  // Real setup time cannot count toward the deadline: the clock only moves on tick.
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.after(() => mock.timers.reset());
  const before = requests.length;
  const start = evalTrialStart(trialParams(experimentManifestPath), () => {}, {
    caller: { deadlineMs: 60_000, connected: () => true },
  });
  let outcome: unknown;
  void start.catch((error: unknown) => (outcome = error));
  await fenced;
  // The fence gives up 1 s before the caller's deadline, so its specific error wins the race.
  mock.timers.tick(59_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((outcome as { code?: string } | undefined)?.code, 'STORAGE_RECLAMATION_PENDING');
  assert.equal(requests.length, before);
});
