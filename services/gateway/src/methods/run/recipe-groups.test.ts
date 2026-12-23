import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { RunOutput } from '@farmslot/protocol';

import '../../runtime/mock-pty.test-support.js';

import { retainedRunTaskDirectory } from '../../run-completion/retained-artifacts.js';
import { deleteTestRunIfPresent, retainRunFixture } from '../../run-engine/test-fixtures.js';
import { createRun, getRun, updateRun } from '../../runs/store.js';

import { runRecipeRunsForRun } from './context.js';

test('stale live-run links preserve retained groups and refuse only timed evidence', async (t) => {
  const taskDir = await mkdtemp(path.join(os.tmpdir(), 'retained-recipe-groups-'));
  const directory = path.join(taskDir, 'artifacts/recipe-runs/new');
  await mkdir(directory, { recursive: true });
  await cp(
    new URL(
      '../../../../../docs/examples/recipes/farmslot/artifacts/provenance-smoke/',
      import.meta.url,
    ),
    directory,
    { recursive: true },
  );
  await writeFile(
    path.join(taskDir, 'artifacts/latest-valid-recipe-run.json'),
    JSON.stringify({ version: 1, relativeArtifactRoot: 'recipe-runs/new' }),
  );
  const run = createRun({ flowType: 'dev', project: 'test-project', ticketOrPr: 'GROUPS' });
  updateRun(run.id, { taskFile: path.join(taskDir, 'TASK.md'), status: 'done' });
  t.after(async () => {
    await deleteTestRunIfPresent(run.id);
    await rm(taskDir, { recursive: true, force: true });
  });
  await retainRunFixture(getRun(run.id)!);
  const result = await runRecipeRunsForRun({
    runId: run.id,
    recipeRunId: 'live-run:previous',
    includeRecordedEvidence: true,
  });
  assert.equal(result.recipeRuns.length, 1);
  assert.equal(
    result.recipeRuns.find((group) => group.id === result.selectedRecipeRunId)?.promoted,
    true,
  );
  assert.equal(result.recordedEvidence?.input, undefined);
  assert.match(result.recordedEvidence?.errors.join(' ') ?? '', /no longer available/);
  const valid = await runRecipeRunsForRun({
    runId: run.id,
    recipeRunId: result.selectedRecipeRunId!,
  });
  assert.equal(valid.selectedRecipeRunId, result.selectedRecipeRunId);
  assert.deepEqual(valid.recipeRuns, result.recipeRuns);
});

const ATTEMPT = 'recipe-runs/20260102000000000-1';

/** A baseline run, a newer attempt the pointer names, and a root manifest that covers criteria. */
async function baselineAndAttempt(evidenceManifest: string): Promise<string> {
  const taskDir = await mkdtemp(path.join(os.tmpdir(), 'baseline-and-attempt-'));
  const artifacts = path.join(taskDir, 'artifacts');
  for (const root of ['recipe-baseline-run', ATTEMPT]) {
    const directory = path.join(artifacts, root);
    await cp(
      new URL(
        '../../../../../docs/examples/recipes/farmslot/artifacts/provenance-smoke/',
        import.meta.url,
      ),
      directory,
      { recursive: true },
    );
    await mkdir(path.join(directory, 'screenshots'));
    await writeFile(path.join(directory, 'screenshots/ac1.png'), `${root} pixels`);
    const manifestFile = path.join(directory, 'artifact-manifest.json');
    const manifest: { artifacts: unknown[] } = JSON.parse(await readFile(manifestFile, 'utf8'));
    manifest.artifacts.push({ path: 'screenshots/ac1.png', type: 'screenshot', label: 'Result' });
    await writeFile(manifestFile, JSON.stringify(manifest));
  }
  await writeFile(
    path.join(artifacts, 'latest-valid-recipe-run.json'),
    JSON.stringify({ version: 1, relativeArtifactRoot: ATTEMPT }),
  );
  await writeFile(path.join(artifacts, 'evidence-manifest.json'), evidenceManifest);
  return taskDir;
}

async function capturedOutput(taskDir: string): Promise<RunOutput> {
  const files = (await readdir(taskDir, { recursive: true, withFileTypes: true })).filter((entry) =>
    entry.isFile(),
  );
  const artifactManifest = await Promise.all(
    files.map(async (entry) => {
      const file = path.join(entry.parentPath, entry.name);
      const sha256 = createHash('sha256')
        .update(await readFile(file))
        .digest('hex');
      return { path: path.relative(taskDir, file), purpose: 'evidence', sha256 };
    }),
  );
  return {
    capturedAt: '2026-01-02T00:00:00.000Z',
    workerFinished: true,
    manifestDigest: 'captured-output',
    reportPath: `artifacts/${ATTEMPT}/summary.json`,
    artifactManifest,
  };
}

test('a baseline beside a newer attempt: both reads serve the pointer attempt and its covers', async (t) => {
  const taskDir = await baselineAndAttempt(
    JSON.stringify({
      version: 1,
      standalone: [
        { label: 'Result', covers: ['AC1', 'AC-2'], file: `${ATTEMPT}/screenshots/ac1.png` },
        // Another attempt's image, a missing file and an escape never link to this package.
        { label: 'Old', covers: ['AC-3'], file: 'recipe-baseline-run/screenshots/ac1.png' },
        { label: 'Gone', covers: ['AC-3'], file: `${ATTEMPT}/screenshots/gone.png` },
        { label: 'Out', covers: ['AC-3'], file: `${ATTEMPT}/../../secret.png` },
        { label: 'Uncovered', file: `${ATTEMPT}/screenshots/ac1.png` },
      ],
    }),
  );
  const run = createRun({ flowType: 'dev', project: 'test-project', ticketOrPr: 'POINTER' });
  t.after(async () => {
    await deleteTestRunIfPresent(run.id);
    await rm(taskDir, { recursive: true, force: true });
  });
  const output = await capturedOutput(taskDir);
  updateRun(run.id, {
    taskFile: path.join(taskDir, 'TASK.md'),
    status: 'reviewing',
    output,
    decisions: [
      {
        id: 'output',
        type: 'engine_output_review',
        title: 'Review run output',
        description: '',
        actions: [],
        createdAt: output.capturedAt,
        payload: {
          kind: 'output-review',
          manifestDigest: output.manifestDigest,
          reportPath: output.reportPath!,
        },
      },
    ],
  });
  await retainRunFixture(getRun(run.id)!);

  const captureLinks = [
    { id: 'AC-1', evidence: ['screenshots/ac1.png'] },
    { id: 'AC-2', evidence: ['screenshots/ac1.png'] },
  ];
  const plain = await runRecipeRunsForRun({ runId: run.id, includeRecordedEvidence: true });
  assert.equal(plain.recipeRuns.length, 2);
  // The order clients must not read as a ranking: the stale baseline comes first.
  assert.match(plain.recipeRuns[0]!.artifactRoot ?? '', /recipe-baseline-run$/);
  const promoted = plain.recipeRuns.filter((group) => group.promoted);
  assert.equal(promoted.length, 1);
  assert.match(promoted[0]!.artifactRoot ?? '', new RegExp(`${ATTEMPT}$`));
  assert.equal(plain.selectedRecipeRunId, promoted[0]!.id);
  assert.equal(plain.recordedEvidence?.packagePath, ATTEMPT);
  assert.deepEqual(plain.recordedEvidence?.captureLinks, captureLinks);

  const review = await runRecipeRunsForRun({
    runId: run.id,
    decisionId: 'output',
    evidenceSnapshotHash: output.manifestDigest,
    includeRecordedEvidence: true,
  });
  // Null: this read's media paths are relative to the task, not to a selected attempt.
  assert.equal(review.selectedRecipeRunId, null);
  assert.equal(review.recordedEvidence?.packagePath, ATTEMPT);
  assert.equal(review.recordedEvidence?.artifactPrefix, `artifacts/${ATTEMPT}/`);
  assert.deepEqual(review.recordedEvidence?.captureLinks, captureLinks);

  const baseline = await runRecipeRunsForRun({
    runId: run.id,
    recipeRunId: plain.recipeRuns[0]!.id,
    includeRecordedEvidence: true,
  });
  assert.equal(baseline.recordedEvidence?.packagePath, 'recipe-baseline-run');
  assert.deepEqual(baseline.recordedEvidence?.captureLinks, [
    { id: 'AC-3', evidence: ['screenshots/ac1.png'] },
  ]);
});

test('an unreadable or invalid evidence manifest links nothing and keeps the evidence', async (t) => {
  for (const [index, text] of ['{ not json', '{"standalone":[{"covers":"AC-1"}]}'].entries()) {
    const taskDir = await baselineAndAttempt(text);
    const run = createRun({
      flowType: 'dev',
      project: 'test-project',
      ticketOrPr: `BROKEN-${index}`,
    });
    t.after(async () => {
      await deleteTestRunIfPresent(run.id);
      await rm(taskDir, { recursive: true, force: true });
    });
    updateRun(run.id, { taskFile: path.join(taskDir, 'TASK.md'), status: 'done' });
    await retainRunFixture(getRun(run.id)!);
    const read = await runRecipeRunsForRun({ runId: run.id, includeRecordedEvidence: true });
    assert.equal(read.recordedEvidence?.packagePath, ATTEMPT);
    assert.equal(read.recordedEvidence?.captureLinks, undefined);
  }
});

test('a damaged retained evidence manifest is reported and leaves the package verified', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const taskDir = await baselineAndAttempt(
    JSON.stringify({
      version: 1,
      standalone: [{ label: 'Result', covers: ['AC-1'], file: `${ATTEMPT}/screenshots/ac1.png` }],
    }),
  );
  const run = createRun({ flowType: 'dev', project: 'test-project', ticketOrPr: 'DAMAGED' });
  t.after(async () => {
    await deleteTestRunIfPresent(run.id);
    await rm(taskDir, { recursive: true, force: true });
  });
  updateRun(run.id, { taskFile: path.join(taskDir, 'TASK.md'), status: 'done' });
  await retainRunFixture(getRun(run.id)!);
  const params = { runId: run.id, includeRecordedEvidence: true };
  const intact = await runRecipeRunsForRun(params);
  assert.equal(intact.recordedEvidence?.captureLinks?.length, 1);

  const retained = path.join(
    await retainedRunTaskDirectory(getRun(run.id)!),
    'artifacts/evidence-manifest.json',
  );
  await chmod(retained, 0o600);
  await writeFile(retained, '{}');
  const read = await runRecipeRunsForRun(params);
  assert.equal(read.recordedEvidence?.packagePath, ATTEMPT);
  assert.deepEqual(read.recordedEvidence?.errors, intact.recordedEvidence?.errors);
  assert.equal(read.recordedEvidence?.captureLinks, undefined);
  const entry = read.recordedEvidence?.report?.artifactManifest?.filter(
    (artifact) => artifact.path === 'artifacts/evidence-manifest.json',
  );
  assert.deepEqual(
    entry?.map(({ availability }) => availability),
    ['missing'],
  );
});
