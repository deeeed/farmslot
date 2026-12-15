import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import {
  type ProjectQaConfig,
  type QueueItem,
  resolveReviewQaDispatch,
  ReviewQaConfigurationError,
  type RunCreateParams,
  type SlotStatus,
} from '@farmslot/protocol';

const root = mkdtempSync(path.join(tmpdir(), 'qa-run-admission-'));
const previous = {
  FARMSLOT_PROJECTS_DIR: process.env.FARMSLOT_PROJECTS_DIR,
  FARMSLOT_RUNS_DIR: process.env.FARMSLOT_RUNS_DIR,
  FARMSLOT_DISABLE_RUN_ENGINE_START: process.env.FARMSLOT_DISABLE_RUN_ENGINE_START,
};
process.env.FARMSLOT_PROJECTS_DIR = path.join(root, 'projects');
process.env.FARMSLOT_RUNS_DIR = path.join(root, 'runs');
process.env.FARMSLOT_DISABLE_RUN_ENGINE_START = '1';
mkdirSync(process.env.FARMSLOT_PROJECTS_DIR, { recursive: true });
after(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});
const { runCreate, queuedQaExpectation, assertExpectedQaSelection } = await import('../run.js');
const { invalidateProjectVarsCache } = await import('../../core/config.js');
const { getAllRuns, getRun, updateRun, deleteRun } = await import('../../runs/store.js');
const { migrateQueuedReviewQa } = await import('../../backlog/review-qa-migration.js');
const { runReplayStep } = await import('./replay-step.js');
const qa: ProjectQaConfig = {
  default_profile: 'pr',
  profiles: [
    { id: 'pr', title: 'PR validation', template_id: 'validation/shared', inputs: { scope: 'pr' } },
  ],
};
let sequence = 0;
function fixture() {
  const project = `qa-boundary-${++sequence}`;
  const directory = path.join(root, 'projects', project);
  mkdirSync(directory, { recursive: true });
  const config = {
    name: project,
    ci: { repo: 'example/app' },
    execution_templates: { sources: [] },
    qa: structuredClone(qa),
    workflow_defaults: {
      qa: {
        review: {
          mode: 'cold' as const,
          workflow: 'qa' as const,
          qaInputs: {} as Record<string, string>,
        },
      },
    },
  };
  const save = () => {
    writeFileSync(path.join(directory, 'project.json'), JSON.stringify(config));
    invalidateProjectVarsCache(project);
  };
  save();
  const item: QueueItem = {
    id: `queued-${project}`,
    project,
    flowType: 'review-pr',
    ticketOrPr: 'example/app#42',
    priority: 10,
    status: 'queued',
    createdAt: new Date().toISOString(),
    reviewValidationDepth: 'full-live',
  };
  migrateQueuedReviewQa(item, config.qa, config.workflow_defaults);
  const expected = queuedQaExpectation(item)!;
  const params = {
    flowType: 'qa' as const,
    project,
    ticketOrPr: item.ticketOrPr,
    mode: 'autonomous' as const,
    qaProfileId: item.qaProfileId,
    qaInputs: item.qaInputs,
    executionTemplateId: item.executionTemplateId,
  };
  return { config, save, item, expected, params };
}
async function cleanup(id: string) {
  if (getRun(id)) {
    updateRun(id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(id);
  }
}

test('late farm QA input additions are rejected at the final create boundary without a Run or queue stamp', async () => {
  const f = fixture();
  f.config.workflow_defaults.qa.review.qaInputs.addedAfterQueueCheck = 'unrequested';
  f.save();
  const before = getAllRuns().length;
  let reachedBoundary = false,
    stamped = false;
  await assert.rejects(
    runCreate(f.params, () => {}, {
      expectedQa: f.expected,
      beforeCreate: () => {
        reachedBoundary = true;
      },
      afterCreateSync: () => {
        stamped = true;
      },
      awaitPersist: true,
    }),
    (error) =>
      error instanceof ReviewQaConfigurationError && /changed while queued/.test(error.message),
  );
  assert.equal(reachedBoundary, true);
  assert.equal(stamped, false);
  assert.equal(getAllRuns().length, before);
  assert.deepEqual(f.item.qaInputs, { scope: 'pr' });
});

test('a matching queued selection creates only its frozen QA inputs', async (t) => {
  const f = fixture();
  const result = await runCreate(f.params, () => {}, {
    expectedQa: f.expected,
    awaitPersist: true,
  });
  t.after(() => cleanup(result.run.id));
  assert.equal(result.run.flowType, 'qa');
  assert.equal(result.run.qa?.profile.id, 'pr');
  assert.equal(result.run.qa?.profile.template_id, 'validation/shared');
  assert.deepEqual(result.run.qa?.inputs, f.expected.inputs);
});

test('public direct QA can still resolve current defaults without a queued expectation', async (t) => {
  const f = fixture();
  f.config.workflow_defaults.qa.review.qaInputs.directDefault = 'current';
  f.save();
  const result = await runCreate(f.params, () => {}, { awaitPersist: true });
  t.after(() => cleanup(result.run.id));
  assert.deepEqual(result.run.qa?.inputs, { directDefault: 'current', scope: 'pr' });
});

test('an admitted manual QA title can replay COMPLETE without replacing its frozen QA', async (t) => {
  const f = fixture();
  const result = await runCreate(
    { ...f.params, ticketOrPr: 'Recorded iOS AC3 after two local passes' },
    () => {},
    { awaitPersist: true },
  );
  t.after(() => cleanup(result.run.id));
  updateRun(result.run.id, {
    status: 'completing',
    steps: result.run.steps.map((step) =>
      step.name === 'complete'
        ? { ...step, status: 'failed', outputs: { gatePrerequisiteRefusal: {} } }
        : { ...step, status: 'done' },
    ),
    metrics: { ...result.run.metrics, outcome: 'partial' },
  });
  const frozenQa = structuredClone(result.run.qa);
  f.config.qa.profiles[0].title = 'Changed after admission';
  f.save();
  const frozenSteps = structuredClone(result.run.steps.filter((step) => step.name !== 'complete'));
  const replayed = await runReplayStep(
    { runId: result.run.id, stepName: 'complete', triggeredBy: 'operator' },
    () => {},
  );
  assert.equal(replayed.run.id, result.run.id);
  assert.equal(replayed.run.ticketOrPr, 'Recorded iOS AC3 after two local passes');
  assert.equal(replayed.run.steps.find((step) => step.name === 'complete')?.status, 'pending');
  assert.deepEqual(replayed.run.qa, frozenQa);
  assert.deepEqual(
    replayed.run.steps.filter((step) => step.name !== 'complete'),
    frozenSteps,
  );
  assert.equal(replayed.run.metrics.outcome, 'partial');
});

test('the trusted expectation is detached before asynchronous creation work', async () => {
  const f = fixture();
  f.config.workflow_defaults.qa.review.qaInputs.addedAfterQueueCheck = 'unrequested';
  f.save();
  await assert.rejects(
    runCreate(f.params, () => {}, {
      expectedQa: f.expected,
      beforeCreateAsync: async () => {
        f.expected.inputs.addedAfterQueueCheck = 'unrequested';
      },
      awaitPersist: true,
    }),
    /changed while queued/,
  );
});

test('profile id, template id and effective inputs are all part of the queued expectation', () => {
  const f = fixture();
  const selected = resolveReviewQaDispatch(f.params, qa)!;
  assertExpectedQaSelection(selected, f.expected);
  for (const expected of [
    { ...f.expected, profileId: 'other' },
    { ...f.expected, templateId: 'validation/other' },
    { ...f.expected, inputs: { scope: 'release' } },
  ])
    assert.throws(() => assertExpectedQaSelection(selected, expected), /changed while queued/);
  assert.throws(() => assertExpectedQaSelection(undefined, f.expected), /changed while queued/);
  assert.throws(() => queuedQaExpectation({ flowType: 'qa' }), /lacks its admitted/);
  assert.equal(queuedQaExpectation({ flowType: 'dev' }), undefined);
  f.item.qaInputs!.scope = 'changed';
  assert.deepEqual(f.expected.inputs, { scope: 'pr' });
});

test('RPC parameters cannot supply a trusted queued expectation', async () => {
  const f = fixture();
  const forged = { ...f.params, expectedQa: f.expected };
  await assert.rejects(
    runCreate(forged, () => {}),
    /cannot be supplied in run parameters/,
  );
});

test('ambiguous QA without a profile refuses with choices before creating a Run', async () => {
  const f = fixture();
  delete f.config.qa.default_profile;
  f.config.qa.profiles.push({
    id: 'release',
    title: 'Release validation',
    template_id: 'validation/shared',
  });
  f.save();
  const before = getAllRuns().map((run) => run.id);
  await assert.rejects(
    runCreate({ ...f.params, qaProfileId: undefined, executionTemplateId: undefined }, () => {}),
    (error: unknown) => {
      assert.ok(error instanceof ReviewQaConfigurationError);
      assert.equal(error.code, 'REVIEW_QA_NEEDS_CONFIGURATION');
      assert.deepEqual(error.details?.qaProfiles, [
        { id: 'pr', title: 'PR validation' },
        { id: 'release', title: 'Release validation' },
      ]);
      return true;
    },
  );
  assert.deepEqual(
    getAllRuns().map((run) => run.id),
    before,
  );
});

test('proof admission refuses full-profile drift even when IDs and effective inputs match', () => {
  const f = fixture();
  const selected = resolveReviewQaDispatch(f.params, qa)!;
  assert.equal(selected.flowType, 'qa');
  if (selected.flowType !== 'qa') assert.fail('Expected admitted QA');
  assertExpectedQaSelection(selected, { ...f.expected, profile: selected.qa.profile });
  assert.throws(
    () =>
      assertExpectedQaSelection(selected, {
        ...f.expected,
        profile: { ...selected.qa.profile, title: 'Changed after admission' },
      }),
    /changed while queued/,
  );
});

const source = { headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40) };
const { firstOutputFixture, proofInputFixture } =
  await import('../../evals/first-output.test-support.js');
const { retainRunFixture, overwriteRetainedFixture } =
  await import('../../run-engine/test-fixtures.js');
const { writeQaInput, buildQaTaskSection } = await import('../../tasks/qa-input.js');
const { readFileSync, existsSync, symlinkSync } = await import('node:fs');

async function prior(
  t: import('node:test').TestContext,
  f: ReturnType<typeof fixture>,
  status: 'done' | 'failed' | 'blocked' = 'failed',
) {
  const { run } = await runCreate(f.params, () => {}, { awaitPersist: true });
  t.after(() => cleanup(run.id));
  const dir = path.join(root, run.id);
  const artifacts = path.join(dir, 'artifacts');
  mkdirSync(artifacts, { recursive: true });
  const taskFile = path.join(dir, 'TASK.md');
  writeFileSync(taskFile, '# QA');
  writeFileSync(path.join(artifacts, 'qa-scope.json'), JSON.stringify(source));
  return { run: updateRun(run.id, { taskFile, slotId: 'prior-slot', status }), artifacts, dir };
}

test('warm QA stages only safe retained drafts and retries byte-for-byte', async (t) => {
  const f = fixture();
  const { run, artifacts, dir } = await prior(t, f);
  const files = [
    'recipe.json',
    'recipe-coverage.md',
    'report-data.json',
    'qa-suite/suite-scope.json',
    'task-actions/actions/check.ts',
  ];
  for (const name of [
    ...files,
    'qa-suite/smoke/recipe.json',
    'task-actions/.env',
    'task-actions/logs/raw.json',
    'task-actions/trace.json',
    'task-actions/credentials.json',
    'task-actions/inputs/token.json',
    'task-actions/shot.png',
    'task-actions/video.mov',
    'task-actions/file.log',
    'task-actions/../excluded.json',
  ]) {
    mkdirSync(path.dirname(path.join(artifacts, name)), { recursive: true });
    writeFileSync(path.join(artifacts, name), '{}');
  }
  symlinkSync(path.join(dir, 'TASK.md'), path.join(artifacts, 'learnings.md'));
  symlinkSync(root, path.join(artifacts, 'task-actions/escape'));
  writeFileSync(path.join(artifacts, 'task-actions/large.ts'), Buffer.alloc(2 * 1024 * 1024 + 1));
  writeFileSync(
    path.join(artifacts, 'qa-suite/suite-result.json'),
    JSON.stringify({
      resolutions: [
        { id: 'one', kind: 'verdict', status: 'pass' },
        { id: 'two', kind: 'verdict', status: 'fail' },
        { id: 'three', kind: 'not_executed' },
      ],
    }),
  );
  const { run: next } = await runCreate(
    { ...f.params, qaMode: 'warm', ticketOrPr: 'https://github.com/example/app/pull/42/files' },
    () => {},
    { awaitPersist: true },
  );
  t.after(() => cleanup(next.id));
  const wire = { version: 1, runId: run.id, ...source, stagedDir: 'inputs/prior-qa' };
  assert.equal(next.qaMode, 'warm');
  const { draftsDigest, ...admitted } = next.priorQa!;
  assert.match(draftsDigest, /^sha256:[a-f0-9]{64}$/);
  assert.deepEqual(admitted, { ...wire, priorStatus: 'failed', priorSlotId: 'prior-slot' });
  next.executionTemplate = proofInputFixture().executionTemplate;
  const task = path.join(root, next.id);
  mkdirSync(path.join(task, 'inputs'), { recursive: true });
  updateRun(run.id, { slotId: null });
  await writeQaInput(task, next);
  await writeQaInput(task, next);
  assert.deepEqual(
    JSON.parse(readFileSync(path.join(task, 'inputs/qa.json'), 'utf8')).priorQa,
    wire,
  );
  const staged = path.join(task, wire.stagedDir);
  const expected = [...files, 'qa-scope.json', 'qa-suite/suite-result.json'].sort();
  assert.deepEqual(JSON.parse(readFileSync(path.join(staged, 'manifest.json'), 'utf8')), {
    schemaVersion: 1,
    priorRunId: run.id,
    priorHeadSha: source.headSha,
    priorBaseSha: source.baseSha,
    priorProofDigest: null,
    priorStatus: 'failed',
    stagedFiles: expected,
    priorCaseOutcomes: { one: 'pass', two: 'fail', three: 'not_executed' },
  });
  const { readdirSync } = await import('node:fs');
  assert.deepEqual(
    readdirSync(staged, { recursive: true, withFileTypes: true })
      .filter((x) => !x.isDirectory())
      .map((x) => path.relative(staged, path.join(x.parentPath, x.name)))
      .sort(),
    [...expected, 'manifest.json'].sort(),
  );
  assert.match(
    buildQaTaskSection(task, next),
    /inputs\/prior-qa[\s\S]*replay-all[\s\S]*screenshots/i,
  );
  writeFileSync(path.join(staged, 'recipe.json'), 'changed');
  await assert.rejects(writeQaInput(task, next));
});

test('explicit warm QA reads the verified bundle after the task is removed', async (t) => {
  const f = fixture();
  const { run, dir, artifacts } = await prior(t, f, 'done');
  // Layer 1 parity: the digest of the exact qa-proof.json bytes, not a digest it claims.
  const proof = JSON.stringify({ proofDigest: 'sha256:' + 'c'.repeat(64) });
  writeFileSync(path.join(artifacts, 'qa-proof.json'), proof);
  const proofDigest = 'sha256:' + createHash('sha256').update(proof).digest('hex');
  await retainRunFixture(run);
  rmSync(dir, { recursive: true });
  const { run: next } = await runCreate({ ...f.params, priorQaRunId: run.id }, () => {}, {
    awaitPersist: true,
  });
  t.after(() => cleanup(next.id));
  assert.equal(next.qaMode, 'warm');
  assert.equal(next.priorQa?.proofDigest, proofDigest);
  const task = path.join(root, next.id);
  mkdirSync(path.join(task, 'inputs'), { recursive: true });
  await writeQaInput(task, { ...next, executionTemplate: proofInputFixture().executionTemplate });
  assert.match(buildQaTaskSection(task, next), /rebuild missing recipes[\s\S]*replay-all/i);
  assert.equal(
    JSON.parse(readFileSync(path.join(task, 'inputs/prior-qa/manifest.json'), 'utf8'))
      .priorProofDigest,
    proofDigest,
  );
});

test('warm admission fails closed for missing scope, wrong lineage, forged references and blind evals', async (t) => {
  const f = fixture();
  const args = { ...f.params, qaMode: 'warm' as const };
  const launch = (extra: object) =>
    runCreate({ ...args, ...extra }, () => {}, { awaitPersist: true });
  await assert.rejects(launch({}), { code: 'FAILED_PRECONDITION' });
  const { run, artifacts } = await prior(t, f);
  const explicit = { priorQaRunId: run.id };
  await assert.rejects(launch({ ...explicit, ticketOrPr: 'example/app#43' }), /prior QA/i);
  await assert.rejects(launch({ priorQa: source }), /gateway-owned/i);
  await assert.rejects(launch({ flowType: 'dev' }), { code: 'INVALID_PARAMS' });
  const blind = await firstOutputFixture(path.join(root, 'blind'), run);
  blind.engineState!.evalExperiment!.blind!.proof = proofInputFixture();
  await assert.rejects(launch({ engineState: blind.engineState }), /blind/i);
  updateRun(run.id, { engineState: blind.engineState });
  await assert.rejects(launch(explicit), /prior QA/i);
  updateRun(run.id, { engineState: undefined, qaSource: source });
  rmSync(path.join(artifacts, 'qa-scope.json'));
  await assert.rejects(launch(explicit), /qa-scope.json/);
  const task = path.join(root, 'blind-input');
  mkdirSync(path.join(task, 'inputs'), { recursive: true });
  const forbidden = {
    ...blind,
    executionTemplate: proofInputFixture().executionTemplate,
    qaMode: 'warm' as const,
    priorQa: {
      version: 1 as const,
      runId: run.id,
      ...source,
      stagedDir: 'inputs/prior-qa' as const,
      draftsDigest: 'sha256:' + 'd'.repeat(64),
      priorStatus: 'failed',
    },
  };
  await assert.rejects(writeQaInput(task, forbidden), /blind/i);
  assert.doesNotMatch(buildQaTaskSection(task, forbidden), /prior-qa|replay-all/);
  assert.equal(existsSync(path.join(task, 'inputs/prior-qa')), false);
  await writeQaInput(task, { ...blind, executionTemplate: forbidden.executionTemplate });
  assert.equal(
    JSON.parse(readFileSync(path.join(task, 'inputs/qa.json'), 'utf8')).priorQa,
    undefined,
  );
  mkdirSync(path.join(task, 'inputs/prior-qa'));
  await assert.rejects(
    writeQaInput(task, { ...blind, executionTemplate: forbidden.executionTemplate }),
    /blind/i,
  );
});

test('automatic warm QA ranks within one branch and refuses ambiguous lineages or ties', async (t) => {
  const f = fixture();
  const older = await prior(t, f, 'done');
  const newer = await prior(t, f, 'blocked');
  const { resolvePriorQaRun } = await import('../../qa/lineage.js');
  const args = { ...f.params, qaMode: 'warm' as const };
  const latest = () => resolvePriorQaRun(args);
  const at = '2026-01-01T00:00:00Z';
  const later = '2026-01-02T00:00:00Z';
  updateRun(older.run.id, { branch: 'one', createdAt: at, completedAt: at });
  updateRun(newer.run.id, { branch: 'one', createdAt: later, completedAt: later });
  assert.equal((await latest())?.runId, newer.run.id);
  updateRun(newer.run.id, { branch: 'two' });
  await assert.rejects(latest(), /ambiguous/i);
  assert.equal(
    (await resolvePriorQaRun({ ...args, priorQaRunId: older.run.id }))?.runId,
    older.run.id,
  );
  updateRun(newer.run.id, { branch: 'one', createdAt: at, completedAt: at });
  await assert.rejects(latest(), /ambiguous/i);
  for (const patch of [
    { project: 'other' },
    { qaProfileId: 'other' },
    { ticketOrPr: 'other/app#42' },
  ])
    await assert.rejects(
      resolvePriorQaRun({ ...args, ...patch, priorQaRunId: older.run.id }),
      /prior QA/i,
    );
});

test('proof experiment creation rejects warm inputs before looking up a source', async () => {
  const { evalExperimentCreate } = await import('../eval.js');
  for (const extra of [{ qaMode: 'warm' }, { priorQaRunId: 'prior' }])
    await assert.rejects(
      evalExperimentCreate({
        project: 'fixture',
        taskProfile: 'proof',
        source: { kind: 'git-ref', ref: 'main' },
        ...extra,
      }),
      /blind/i,
    );
});

const proofTemplate = () => proofInputFixture().executionTemplate;
const failedPrecondition = (pattern: RegExp) => (error: unknown) =>
  error instanceof Error &&
  (error as Error & { code?: string }).code === 'FAILED_PRECONDITION' &&
  pattern.test(error.message);

test('warm QA refuses --task-file at create intake', async () => {
  const f = fixture();
  const taskFile = path.join(root, 'operator-task', 'TASK.md');
  for (const extra of [{ qaMode: 'warm' as const }, { priorQaRunId: 'prior' }])
    await assert.rejects(
      runCreate({ ...f.params, ...extra, taskFile }, () => {}),
      failedPrecondition(
        /^Warm QA requires generated QA task inputs and cannot be combined with --task-file\.$/,
      ),
    );
});

test('unreadable retained bundles refuse explicit and automatic warm QA with their cause', async (t) => {
  const f = fixture();
  const older = await prior(t, f, 'done');
  const newer = await prior(t, f, 'done');
  const at = '2026-01-01T00:00:00Z';
  const later = '2026-01-02T00:00:00Z';
  updateRun(older.run.id, { branch: 'one', createdAt: at, completedAt: at });
  updateRun(newer.run.id, { branch: 'one', createdAt: later, completedAt: later });
  writeFileSync(path.join(newer.artifacts, 'recipe.json'), '{}');
  await retainRunFixture(newer.run);
  await overwriteRetainedFixture(newer.run, 'artifacts/recipe.json', 'tampered');
  const { resolvePriorQaRun } = await import('../../qa/lineage.js');
  const unreadable = failedPrecondition(
    new RegExp(
      `^Prior QA run ${newer.run.id} retained bundle \\S+ failed at (open-bundle|read-file): .+`,
    ),
  );
  await assert.rejects(
    runCreate({ ...f.params, priorQaRunId: newer.run.id }, () => {}),
    unreadable,
  );
  // The older readable run on the same branch must not be substituted.
  await assert.rejects(resolvePriorQaRun({ ...f.params, qaMode: 'warm' }), unreadable);
});

test('a retained backfill after admission cannot swap the admitted drafts', async (t) => {
  const f = fixture();
  const { run, artifacts } = await prior(t, f, 'done');
  writeFileSync(path.join(artifacts, 'recipe.json'), '{"admitted":true}');
  const { run: next } = await runCreate({ ...f.params, priorQaRunId: run.id }, () => {}, {
    awaitPersist: true,
  });
  t.after(() => cleanup(next.id));
  writeFileSync(path.join(artifacts, 'recipe.json'), '{"backfilled":true}');
  await retainRunFixture(run);
  const task = path.join(root, next.id);
  mkdirSync(path.join(task, 'inputs'), { recursive: true });
  await assert.rejects(
    writeQaInput(task, { ...next, executionTemplate: proofTemplate() }),
    /drafts changed after admission/,
  );
  assert.equal(existsSync(path.join(task, 'inputs/prior-qa')), false);
});

test('warm QA never stages credential literals in any key casing', async (t) => {
  const f = fixture();
  const { run, artifacts } = await prior(t, f);
  const secrets: Record<string, string> = {
    'task-actions/login.ts': "const auth = { accessToken: 'ya29a0AfH6SMBx1234567890' };\n",
    'task-actions/refresh.sh':
      'curl -d "access_token=ya29.a0AfH6SMBx1234567890&grant_type=client_credentials"\n',
    'qa-suite/suite-scope.json': "password: 'Sup3rSecretPass1'\n",
    'report-data.json': '{"api_key": "AbCdEf0123456789xyz"}',
    'learnings.md': 'Send Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.e30.abc123 first.\n',
    'task-actions/fetch-oauth.ts':
      "await fetch('https://auth.example/token', { method: 'POST', body: 'access_token=ya29a0AfH6SMBx1234567890&grant_type=client_credentials' });\n",
    'task-actions/escaped-json.ts':
      'const body = "{\\"accessToken\\": \\"ya29a0AfH6SMBx1234567890\\"}";\n',
    'task-actions/query-url.ts':
      "const url = 'https://api.example/x?access_token=ya29a0AfH6SMBx1234567890';\n",
    // Assembled so no key-shaped literal sits in the source.
    'task-actions/deploy-key.json': JSON.stringify({
      key: `${'-'.repeat(5)}BEGIN OPENSSH PRIVATE KEY${'-'.repeat(5)}\nAAAA`,
    }),
  };
  const allowed: Record<string, string> = {
    'recipe.json': '{"title": "Open a BTC long", "tokenSymbol": "USDC", "key": "row-BTC"}',
    'task-actions/session.ts': 'const accessToken = process.env.ACCESS_TOKEN ?? "$ACCESS_TOKEN";\n',
  };
  for (const [name, text] of Object.entries({ ...secrets, ...allowed })) {
    mkdirSync(path.dirname(path.join(artifacts, name)), { recursive: true });
    writeFileSync(path.join(artifacts, name), text);
  }
  const { run: next } = await runCreate({ ...f.params, priorQaRunId: run.id }, () => {}, {
    awaitPersist: true,
  });
  t.after(() => cleanup(next.id));
  const task = path.join(root, next.id);
  mkdirSync(path.join(task, 'inputs'), { recursive: true });
  await writeQaInput(task, { ...next, executionTemplate: proofTemplate() });
  const manifest = JSON.parse(
    readFileSync(path.join(task, 'inputs/prior-qa/manifest.json'), 'utf8'),
  );
  assert.deepEqual(manifest.stagedFiles, ['qa-scope.json', ...Object.keys(allowed)].sort());
  for (const name of Object.keys(secrets)) {
    assert.equal(manifest.stagedFiles.includes(name), false, name);
    assert.equal(existsSync(path.join(task, 'inputs/prior-qa', name)), false, name);
  }
});

async function stagedManifest(params: RunCreateParams) {
  const { run: next } = await runCreate(params, () => {}, { awaitPersist: true });
  try {
    const task = path.join(root, next.id);
    mkdirSync(path.join(task, 'inputs'), { recursive: true });
    await writeQaInput(task, { ...next, executionTemplate: proofTemplate() });
    return JSON.parse(readFileSync(path.join(task, 'inputs/prior-qa/manifest.json'), 'utf8'));
  } finally {
    // One active run per ticket: the next admission needs this one gone.
    await cleanup(next.id);
  }
}

test('warm QA manifest matches Layer 1 proof digest and declared case outcomes', async (t) => {
  const f = fixture();
  const { run, artifacts } = await prior(t, f);
  const resultDigest = 'sha256:' + 'e'.repeat(64);
  mkdirSync(path.join(artifacts, 'qa-suite'), { recursive: true });
  const cases = [{ id: 'one' }, { id: 'two' }, { title: 'no id' }];
  writeFileSync(path.join(artifacts, 'qa-suite/suite-scope.json'), JSON.stringify({ cases }));
  writeFileSync(
    path.join(artifacts, 'qa-result.json'),
    JSON.stringify({ proofDigest: resultDigest }),
  );
  const params = { ...f.params, priorQaRunId: run.id };
  // A failed run that declared cases but never wrote suite-result.json.
  const first = await stagedManifest(params);
  assert.equal(first.priorProofDigest, resultDigest);
  assert.deepEqual(first.priorCaseOutcomes, { one: 'not_executed', two: 'not_executed' });
  const proof = `{ "proofDigest": "${resultDigest}" }\n`;
  writeFileSync(path.join(artifacts, 'qa-proof.json'), proof);
  const resolutions = [{ id: 'one', kind: 'verdict', status: 'pass' }];
  writeFileSync(
    path.join(artifacts, 'qa-suite/suite-result.json'),
    JSON.stringify({ resolutions }),
  );
  const second = await stagedManifest(params);
  assert.equal(
    second.priorProofDigest,
    'sha256:' + createHash('sha256').update(proof).digest('hex'),
  );
  assert.deepEqual(second.priorCaseOutcomes, { one: 'pass', two: 'not_executed' });
});

const { resolveDispatchPreviewFromFleet } = await import('../dispatch/preview.js');
const fleetSlot = (slot: string, branch: string) =>
  ({
    slot,
    machine: 'node-' + slot,
    project: 'demo-farm',
    platform: 'ios',
    health: { ssh: 'LOCAL', device: 'sim:OK', devserver: 'OK', cdp: 'Wallet', fixtures: 'OK' },
    branch,
    agent: 'idle',
    enabled: true,
    dispatchable: true,
    lifecycle: 'ready',
    warm: true,
  }) as SlotStatus;

test('warm QA keeps the prior slot preference after a keepWork release', async (t) => {
  const f = fixture();
  const { run } = await prior(t, f);
  // release-run-ownership with keepWork moves the slot to releasedCheckout and clears slotId.
  const releasedCheckout = {
    slotId: 'prior-slot',
    branch: 'old',
    headSha: source.headSha,
    at: new Date().toISOString(),
  };
  updateRun(run.id, { slotId: null, releasedCheckout });
  const { run: next } = await runCreate({ ...f.params, qaMode: 'warm' }, () => {}, {
    awaitPersist: true,
  });
  t.after(() => cleanup(next.id));
  assert.equal(next.priorQa?.priorSlotId, 'prior-slot');
  const fleet = [fleetSlot('cold-slot', 'main'), fleetSlot('prior-slot', 'old')];
  const params = { project: 'demo-farm', flowType: 'qa' as const, ticketOrPr: 'owner/app#4' };
  const choose = (options = {}) =>
    resolveDispatchPreviewFromFleet(params, fleet, undefined, options).preview.slotId;
  assert.equal(choose(), 'cold-slot');
  assert.equal(choose({ priorQa: next.priorQa }), 'prior-slot');
});
