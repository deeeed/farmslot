import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test, type TestContext } from 'node:test';

import {
  Events,
  type Run,
  sanitizeLatestValidRecipeRunPointer,
  validateAcceptanceStatusLedger,
} from '@farmslot/protocol';

import { retainFixtureTask } from '../../../../packages/run-bundle/src/retained.test-support.js';
import type { SlotVars } from '../core/config.js';
import { slotWriteFiles } from '../core/slot-io.js';

const isolatedHome = mkdtempSync(path.join(os.tmpdir(), 'recipe-rerun-promote-home-'));
process.env.FARMSLOT_HOME = isolatedHome;
after(() => rm(isolatedHome, { recursive: true, force: true }));

await import('../runtime/mock-pty.test-support.js');

const store = await import('../runs/store.js');
let storedRuns: Run[] = [];
mock.module('../runs/store.js', {
  namedExports: {
    ...store,
    getRun: (id: string) => storedRuns.find((run) => run.id === id),
    getRunWithArchived: async (id: string) => storedRuns.find((run) => run.id === id),
    getAllRunsWithArchived: async () => [...storedRuns],
    updateRun: (id: string, patch: Partial<Run>) => {
      const index = storedRuns.findIndex((run) => run.id === id);
      if (index < 0) throw new Error(`Run not found: ${id}`);
      storedRuns[index] = { ...storedRuns[index]!, ...patch };
      return storedRuns[index]!;
    },
    persistRunNow: async () => undefined,
  },
});

const { makeRun } = await import('../run-engine/test-fixtures.js');
const { runBundleStore } = await import('../run-completion/retained-artifacts.js');
const { ensureSlotRecipeReadyForRerun, promoteAndRetainRecipeRerun } =
  await import('./recipe-rerun-promote.js');

function makeLocalSlotVars(repo: string, slotId = 'slot-replay'): SlotVars {
  return {
    slotId,
    machine: 'local-test',
    host: 'localhost',
    repo,
    remoteRepo: repo,
    platform: 'web',
    sshUser: 'test',
    osType: 'darwin',
    claudePath: '',
    codexPath: '',
    opencodePath: '',
    cursorPath: '',
    grokPath: '',
    dispatchCmd: '',
    recycleCmd: '',
    session: 'test',
    slotMode: 'dispatch',
    slotEnabled: true,
    sshTarget: '',
    projectName: 'example',
    resourceVars: {},
    machineEnv: {},
  };
}

async function createRetainedAncestorWithRecipe(
  t: TestContext,
  opts: {
    project?: string;
    familyId?: string;
    prNumber?: number;
    usePromotedPointer?: boolean;
  } = {},
): Promise<Run> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'recipe-rerun-ancestor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const taskDir = path.join(root, 'task');
  await mkdir(path.join(taskDir, 'artifacts', 'recipe-library'), { recursive: true });
  await mkdir(path.join(taskDir, 'artifacts', 'task-actions'), { recursive: true });
  const recipePayload = JSON.stringify({
    schemaVersion: 1,
    name: 'family-proof-recipe',
    steps: [{ id: 'check-1', action: 'assert.state' }],
  });
  if (opts.usePromotedPointer) {
    const promotedDir = path.join(taskDir, 'artifacts', 'recipe-runs', 'prior-attempt-1');
    await mkdir(promotedDir, { recursive: true });
    await writeFile(path.join(promotedDir, 'recipe.json'), recipePayload);
    await writeFile(
      path.join(taskDir, 'artifacts', 'latest-valid-recipe-run.json'),
      JSON.stringify({
        version: 1,
        runId: 'prior-attempt-1',
        relativeArtifactRoot: 'recipe-runs/prior-attempt-1',
      }),
    );
  } else {
    await writeFile(path.join(taskDir, 'artifacts', 'recipe.json'), recipePayload);
  }
  await writeFile(
    path.join(taskDir, 'artifacts', 'recipe-library', 'helpers.json'),
    JSON.stringify({ helper: true }),
  );
  await writeFile(
    path.join(taskDir, 'artifacts', 'task-actions', 'verify.mjs'),
    'export default async () => ({ ok: true });\n',
  );
  const ancestor = makeRun({
    id: randomUUID(),
    flowType: 'dev',
    status: 'done',
    project: opts.project ?? 'example',
    familyId: opts.familyId ?? 'family-replay',
    ticketOrPr: `owner/repo#${opts.prNumber ?? 99}`,
    prNumber: opts.prNumber ?? 99,
    taskFile: path.join(taskDir, 'TASK.md'),
    updatedAt: '2026-11-01T10:00:00Z',
  });
  await retainFixtureTask(root, ancestor, await runBundleStore(true));
  return ancestor;
}

test('ensureSlotRecipeReadyForRerun stages recipe.json, libraries, and task-actions from a family ancestor with 0 LLM', async (t) => {
  const ancestor = await createRetainedAncestorWithRecipe(t);
  const slotRepo = await mkdtemp(path.join(os.tmpdir(), 'recipe-rerun-slot-'));
  const localTaskRoot = await mkdtemp(path.join(os.tmpdir(), 'recipe-rerun-local-'));
  t.after(async () => {
    await rm(slotRepo, { recursive: true, force: true });
    await rm(localTaskRoot, { recursive: true, force: true });
  });
  const workerTaskDir = path.join(slotRepo, 'temp', 'tasks', 'pr-complete-1');
  const slotRecipePath = path.join(workerTaskDir, 'artifacts', 'recipe.json');
  const followUp = makeRun({
    id: randomUUID(),
    flowType: 'pr-complete',
    status: 'done',
    parentRunId: ancestor.id,
    project: 'example',
    familyId: 'family-replay',
    ticketOrPr: 'owner/repo#99',
    prNumber: 99,
    slotId: 'slot-replay',
    taskFile: path.join(localTaskRoot, 'TASK.md'),
  });
  storedRuns = [ancestor, followUp];
  const slotVars = makeLocalSlotVars(slotRepo);
  const progressLines: string[] = [];

  const staged = await ensureSlotRecipeReadyForRerun({
    run: followUp,
    slotVars,
    workerTaskDir,
    slotRecipePath,
    sourceRunId: ancestor.id,
    onProgress: (line) => progressLines.push(line),
    deps: {
      slotFileExists: async (_vars, file) => existsSync(file),
      pushRunRecipeToSlot: async () => 0,
      slotWriteFiles,
    },
  });

  assert.equal(staged.staged, true);
  assert.equal(staged.source, 'family-ancestor');
  assert.equal(staged.sourceRunId, ancestor.id);
  assert.equal(staged.fileCount, 3);
  assert.equal(existsSync(slotRecipePath), true);
  assert.match(await readFile(slotRecipePath, 'utf8'), /family-proof-recipe/);
  assert.equal(
    existsSync(path.join(workerTaskDir, 'artifacts', 'recipe-library', 'helpers.json')),
    true,
  );
  assert.equal(
    existsSync(path.join(workerTaskDir, 'artifacts', 'task-actions', 'verify.mjs')),
    true,
  );
  // Local task mirror is updated too so subsequent reads see the staged recipe.
  assert.equal(existsSync(path.join(localTaskRoot, 'artifacts', 'recipe.json')), true);
  assert.ok(progressLines.some((line) => line.includes('(0 LLM)')));
});

test('ensureSlotRecipeReadyForRerun auto-resolves recipe from promoted ancestor pointer when sourceRunId is omitted', async (t) => {
  const ancestor = await createRetainedAncestorWithRecipe(t, { usePromotedPointer: true });
  const slotRepo = await mkdtemp(path.join(os.tmpdir(), 'recipe-rerun-slot-auto-'));
  t.after(() => rm(slotRepo, { recursive: true, force: true }));
  const workerTaskDir = path.join(slotRepo, 'temp', 'tasks', 'pr-complete-auto');
  const slotRecipePath = path.join(workerTaskDir, 'artifacts', 'recipe.json');
  const followUp = makeRun({
    id: randomUUID(),
    flowType: 'pr-complete',
    status: 'done',
    project: 'example',
    familyId: 'family-replay',
    ticketOrPr: 'owner/repo#99',
    prNumber: 99,
    slotId: 'slot-replay',
  });
  storedRuns = [ancestor, followUp];
  const slotVars = makeLocalSlotVars(slotRepo);

  const staged = await ensureSlotRecipeReadyForRerun({
    run: followUp,
    slotVars,
    workerTaskDir,
    slotRecipePath,
    deps: {
      slotFileExists: async (_vars, file) => existsSync(file),
      pushRunRecipeToSlot: async () => 0,
      slotWriteFiles,
    },
  });

  assert.equal(staged.staged, true);
  assert.equal(staged.source, 'family-ancestor');
  assert.equal(staged.sourceRunId, ancestor.id);
  assert.match(await readFile(slotRecipePath, 'utf8'), /family-proof-recipe/);
});

test('ensureSlotRecipeReadyForRerun rejects sourceRunId outside the project family/PR lineage', async (t) => {
  const unrelated = await createRetainedAncestorWithRecipe(t, {
    project: 'other-project',
    familyId: 'other-family',
    prNumber: 777,
  });
  const slotRepo = await mkdtemp(path.join(os.tmpdir(), 'recipe-rerun-slot-reject-'));
  t.after(() => rm(slotRepo, { recursive: true, force: true }));
  const workerTaskDir = path.join(slotRepo, 'temp', 'tasks', 'pr-complete-reject');
  const slotRecipePath = path.join(workerTaskDir, 'artifacts', 'recipe.json');
  const followUp = makeRun({
    id: randomUUID(),
    flowType: 'pr-complete',
    status: 'done',
    project: 'example',
    familyId: 'family-replay',
    ticketOrPr: 'owner/repo#99',
    prNumber: 99,
    slotId: 'slot-replay',
  });
  storedRuns = [unrelated, followUp];
  const slotVars = makeLocalSlotVars(slotRepo);

  await assert.rejects(
    () =>
      ensureSlotRecipeReadyForRerun({
        run: followUp,
        slotVars,
        workerTaskDir,
        slotRecipePath,
        sourceRunId: unrelated.id,
        deps: {
          slotFileExists: async (_vars, file) => existsSync(file),
          pushRunRecipeToSlot: async () => 0,
          slotWriteFiles,
        },
      }),
    /not in the same project family or PR lineage/,
  );
  assert.equal(existsSync(slotRecipePath), false);
});

test('promoteAndRetainRecipeRerun writes latest-valid-recipe-run.json, promotes schema-2 ledger, refreshes artifactBundle, and publishes updates', async (t) => {
  const slotRepo = await mkdtemp(path.join(os.tmpdir(), 'recipe-promote-slot-'));
  const localTaskDir = await mkdtemp(path.join(os.tmpdir(), 'recipe-promote-local-'));
  t.after(async () => {
    await rm(slotRepo, { recursive: true, force: true });
    await rm(localTaskDir, { recursive: true, force: true });
  });
  const requestId = 'recipe-1234abcd';
  const workerTaskDir = path.join(slotRepo, 'temp', 'tasks', 'pr-complete-2');
  const artifactRoot = path.join(workerTaskDir, 'artifacts', 'recipe-runs', requestId);
  await mkdir(artifactRoot, { recursive: true });
  await writeFile(
    path.join(artifactRoot, 'summary.json'),
    JSON.stringify({ status: 'pass', recipeRunId: requestId }),
  );
  await writeFile(path.join(artifactRoot, 'trace.json'), JSON.stringify({ events: [] }));
  await writeFile(
    path.join(artifactRoot, 'acceptance-status.json'),
    JSON.stringify({
      schemaVersion: 2,
      recipeRunId: requestId,
      recording: { status: 'not-required', segments: [] },
      criteria: [
        {
          id: 'AC-1',
          text: 'Replay proves criterion on new head',
          kind: 'acceptance',
          verdict: 'proven',
          proofMode: 'state',
          evidence: ['screenshots/step-1.png'],
          recipeNodes: ['check-1'],
          assertionIndices: [0],
          moments: [],
        },
      ],
    }),
  );

  const followUp = makeRun({
    id: randomUUID(),
    flowType: 'pr-complete',
    status: 'done',
    project: 'example',
    slotId: 'slot-replay',
    taskFile: path.join(localTaskDir, 'TASK.md'),
    liveRecipeContext: {
      source: 'recipe-run-live',
      recipeRunId: requestId,
      artifactRoot,
      artifactManifest: null,
      recipeJson: null,
      recipeQualityArtifact: null,
      qualityReport: null,
      workerLearnings: null,
      isStale: false,
      selectionReason: 'latest-run',
    },
  });
  storedRuns = [followUp];

  const capturedCalls: Array<{ runId: string; mirror: boolean; workerFinished: boolean }> = [];
  const emittedEvents: Array<{ event: string; payload: unknown }> = [];
  let publishedRunCount = 0;
  let publishedProgressSlot = '';
  let publishedProgressRun = '';
  const refreshedDigest = 'a'.repeat(64);

  const result = await promoteAndRetainRecipeRerun({
    runId: followUp.id,
    requestId,
    slotVars: makeLocalSlotVars(slotRepo),
    workerTaskDir,
    artifactRoot,
    emit: (event, payload) => emittedEvents.push({ event, payload }),
    deps: {
      captureRunOutput: async (runId, mirror = true, workerFinished = false) => {
        capturedCalls.push({ runId, mirror, workerFinished });
        const idx = storedRuns.findIndex((r) => r.id === runId);
        storedRuns[idx] = {
          ...storedRuns[idx]!,
          artifactBundle: {
            storeId: 'test-store',
            bundleDigest: refreshedDigest,
            taskKey: 'pr-complete-2',
            manifestDigest: 'b'.repeat(64),
          },
        };
        return 4;
      },
      publishRunResources: () => {
        publishedRunCount += 1;
      },
      publishProgressResources: (slotId, runId) => {
        publishedProgressSlot = slotId;
        publishedProgressRun = runId ?? '';
      },
    },
  });

  assert.equal(result.promoted, true);
  assert.equal(result.retained, true);
  assert.equal(result.ledgerPromoted, true);
  assert.equal(result.bundleDigest, refreshedDigest);
  assert.deepEqual(capturedCalls, [{ runId: followUp.id, mirror: true, workerFinished: true }]);

  const slotPointerRaw = await readFile(
    path.join(workerTaskDir, 'artifacts', 'latest-valid-recipe-run.json'),
    'utf8',
  );
  const pointer = sanitizeLatestValidRecipeRunPointer(JSON.parse(slotPointerRaw));
  assert.ok(pointer);
  assert.equal(pointer.runId, requestId);
  assert.equal(pointer.relativeArtifactRoot, `recipe-runs/${requestId}`);

  const promotedLedgerRaw = await readFile(
    path.join(workerTaskDir, 'artifacts', 'acceptance-status.json'),
    'utf8',
  );
  const promotedLedger = JSON.parse(promotedLedgerRaw);
  assert.deepEqual(validateAcceptanceStatusLedger(promotedLedger), []);
  assert.equal(promotedLedger.recipeRunId, requestId);
  assert.deepEqual(promotedLedger.criteria[0].evidence, [
    `artifacts/recipe-runs/${requestId}/trace.json`,
    `artifacts/recipe-runs/${requestId}/screenshots/step-1.png`,
  ]);

  // Also mirrored into local task directory for immediate progress reads.
  assert.equal(
    existsSync(path.join(localTaskDir, 'artifacts', 'latest-valid-recipe-run.json')),
    true,
  );
  assert.equal(existsSync(path.join(localTaskDir, 'artifacts', 'acceptance-status.json')), true);

  assert.equal(storedRuns[0]?.liveRecipeContext, null);
  assert.equal(publishedRunCount, 1);
  assert.equal(publishedProgressSlot, 'slot-replay');
  assert.equal(publishedProgressRun, followUp.id);
  assert.ok(emittedEvents.some((entry) => entry.event === Events.RUN_UPDATED));
});

test('promoteAndRetainRecipeRerun does not promote or refresh bundle when summary status is not pass', async (t) => {
  const slotRepo = await mkdtemp(path.join(os.tmpdir(), 'recipe-promote-fail-'));
  t.after(() => rm(slotRepo, { recursive: true, force: true }));
  const requestId = 'recipe-fail0001';
  const workerTaskDir = path.join(slotRepo, 'temp', 'tasks', 'pr-complete-fail');
  const artifactRoot = path.join(workerTaskDir, 'artifacts', 'recipe-runs', requestId);
  await mkdir(artifactRoot, { recursive: true });
  await writeFile(
    path.join(artifactRoot, 'summary.json'),
    JSON.stringify({ status: 'fail', recipeRunId: requestId }),
  );

  const followUp = makeRun({
    id: randomUUID(),
    flowType: 'pr-complete',
    status: 'done',
    project: 'example',
    slotId: 'slot-replay',
    taskFile: path.join(slotRepo, 'local', 'TASK.md'),
  });
  storedRuns = [followUp];
  let captureCalled = false;

  const result = await promoteAndRetainRecipeRerun({
    runId: followUp.id,
    requestId,
    slotVars: makeLocalSlotVars(slotRepo),
    workerTaskDir,
    artifactRoot,
    emit: () => undefined,
    deps: {
      captureRunOutput: async () => {
        captureCalled = true;
        return 0;
      },
    },
  });

  assert.equal(result.promoted, false);
  assert.equal(result.retained, false);
  assert.equal(result.reason, 'summary-not-pass');
  assert.equal(captureCalled, false);
  assert.equal(
    existsSync(path.join(workerTaskDir, 'artifacts', 'latest-valid-recipe-run.json')),
    false,
  );
});
