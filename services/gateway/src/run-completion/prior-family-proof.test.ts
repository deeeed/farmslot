import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mock, test, type TestContext } from 'node:test';

import type { Run } from '@farmslot/protocol';

import { retainFixtureTask } from '../../../../packages/run-bundle/src/retained.test-support.js';

await import('../runtime/mock-pty.test-support.js');
const store = await import('../runs/store.js');
let storedRuns: Run[] = [];
mock.module('../runs/store.js', {
  namedExports: {
    ...store,
    getRunWithArchived: async (id: string) => storedRuns.find((run) => run.id === id),
    getAllRunsWithArchived: async () => [...storedRuns],
  },
});

const config = await import('../core/config.js');
let projectRecipeHook: string | undefined;
mock.module('../core/config.js', {
  namedExports: {
    ...config,
    loadProjectVars: async (projectName: string) => ({
      projectName,
      projectConfig: `/tmp/${projectName}/project.json`,
      runtimeDir: '.agent',
      artifactDir: '.agent/artifacts',
      projectJson: {
        hooks: projectRecipeHook ? { recipe_run: projectRecipeHook } : {},
      },
    }),
  },
});

const { makeRun } = await import('../run-engine/test-fixtures.js');
const { runBundleStore } = await import('./retained-artifacts.js');
const { enrichAcceptanceDisplayWithFamilyProof, readPriorFamilyProof } =
  await import('./prior-family-proof.js');

async function makeProvenAncestor(
  t: TestContext,
  opts: {
    project?: string;
    familyId?: string;
    prNumber?: number;
    ticketOrPr?: string;
    headSha?: string;
    updatedAt?: string;
    provenCount?: number;
    totalCount?: number;
    includeRecipe?: boolean;
  } = {},
): Promise<Run> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'prior-family-proof-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const taskDir = path.join(root, 'task');
  await mkdir(path.join(taskDir, 'artifacts'), { recursive: true });
  if (opts.includeRecipe) {
    await writeFile(
      path.join(taskDir, 'artifacts/recipe.json'),
      JSON.stringify({ schemaVersion: 1, name: 'prior-recipe', steps: [] }),
    );
  }
  const total = opts.totalCount ?? 4;
  const proven = opts.provenCount ?? total;
  const criteria = Array.from({ length: total }, (_, index) => ({
    id: `AC-${index + 1}`,
    text: `Criterion ${index + 1}`,
    kind: 'acceptance',
    proofMode: 'state',
    verdict: index < proven ? 'proven' : 'missing',
    evidence: ['artifacts/proof.png'],
    recipeNodes: ['check-1'],
    assertionIndices: [index],
    moments: [],
  }));
  await writeFile(
    path.join(taskDir, 'artifacts/acceptance-status.json'),
    JSON.stringify({
      schemaVersion: 2,
      recipeRunId: 'recipe-run-1',
      recording: { status: 'not-required', segments: [] },
      criteria,
    }),
  );
  const ancestor = makeRun({
    id: randomUUID(),
    flowType: 'dev',
    status: 'done',
    project: opts.project ?? 'example',
    familyId: opts.familyId ?? 'family-1',
    ticketOrPr: opts.ticketOrPr ?? 'owner/repo#42',
    prNumber: opts.prNumber ?? 42,
    taskFile: path.join(taskDir, 'TASK.md'),
    updatedAt: opts.updatedAt ?? '2026-11-01T10:00:00Z',
  });
  if (opts.headSha) {
    ancestor.releasedCheckout = {
      slotId: 'slot-1',
      branch: 'feat/demo',
      headSha: opts.headSha,
      at: '2026-11-01T10:00:00Z',
    };
  }
  await retainFixtureTask(root, ancestor, await runBundleStore(true));
  return ancestor;
}

test('readPriorFamilyProof finds passing retained proof on an ancestor without a publish gate', async (t) => {
  const headSha = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
  const devRun = await makeProvenAncestor(t, { headSha, provenCount: 4, totalCount: 4 });
  const middle = makeRun({
    id: randomUUID(),
    flowType: 'pr-complete',
    status: 'done',
    parentRunId: devRun.id,
    project: 'example',
    familyId: 'family-1',
    ticketOrPr: 'owner/repo#42',
    prNumber: 42,
  });
  storedRuns = [devRun, middle];
  const child = makeRun({
    id: randomUUID(),
    flowType: 'pr-complete',
    status: 'done',
    parentRunId: middle.id,
    project: 'example',
    familyId: 'family-1',
    ticketOrPr: 'owner/repo#42',
    prNumber: 42,
  });
  const hint = await readPriorFamilyProof(child, 4);
  assert.deepEqual(hint, {
    runId: devRun.id,
    headSha,
    provenCount: 4,
    totalCount: 4,
    hasRecipe: true,
  });
});

test('readPriorFamilyProof locates prior proof by familyId/PR when parentRunId is unset', async (t) => {
  const headSha = 'deadbeef00112233445566778899aabbccddeeff';
  const devRun = await makeProvenAncestor(t, { headSha, provenCount: 3, totalCount: 4 });
  storedRuns = [devRun];
  const dashboardChild = makeRun({
    id: randomUUID(),
    flowType: 'pr-complete',
    status: 'done',
    project: 'example',
    familyId: 'other-family',
    ticketOrPr: 'owner/repo#42',
    prNumber: 42,
  });
  const hint = await readPriorFamilyProof(dashboardChild, 4);
  assert.deepEqual(hint, {
    runId: devRun.id,
    headSha,
    provenCount: 3,
    totalCount: 4,
    hasRecipe: true,
  });
});

test('enrichAcceptanceDisplayWithFamilyProof falls back to read-only priorFamilyProof when strict inheritance does not qualify', async (t) => {
  const headSha = '11223344556677889900aabbccddeeff11223344';
  const devRun = await makeProvenAncestor(t, { headSha, provenCount: 2, totalCount: 2 });
  storedRuns = [devRun];
  const child = makeRun({
    id: randomUUID(),
    flowType: 'pr-complete',
    status: 'done',
    parentRunId: devRun.id,
    project: 'example',
    familyId: 'family-1',
    ticketOrPr: 'owner/repo#42',
    prNumber: 42,
  });
  const read = {
    criteria: [
      { id: 'AC-1', text: 'Criterion 1' },
      { id: 'AC-2', text: 'Criterion 2' },
    ],
    ledger: null,
  };
  const prior = await enrichAcceptanceDisplayWithFamilyProof(child, read);
  assert.equal(read.ledger, null);
  assert.deepEqual(prior, {
    runId: devRun.id,
    headSha,
    provenCount: 2,
    totalCount: 2,
    hasRecipe: true,
  });
});

test('readPriorFamilyProof sets canReplay only when ancestor has stageable recipe.json and project defines hooks.recipe_run', async (t) => {
  const headSha = '22334455667788990011aabbccddeeff22334455';
  const devRun = await makeProvenAncestor(t, {
    headSha,
    provenCount: 2,
    totalCount: 2,
    includeRecipe: true,
  });
  storedRuns = [devRun];
  const child = makeRun({
    id: randomUUID(),
    flowType: 'pr-complete',
    status: 'done',
    parentRunId: devRun.id,
    project: 'example',
    familyId: 'family-1',
    ticketOrPr: 'owner/repo#42',
    prNumber: 42,
  });

  projectRecipeHook = undefined;
  const withoutHook = await readPriorFamilyProof(child, 2);
  assert.equal(withoutHook?.hasRecipe, true);
  assert.equal(withoutHook?.canReplay, undefined);

  projectRecipeHook = 'node runner.js --recipe {{recipe_path}} --artifacts-dir {{artifacts_dir}}';
  t.after(() => {
    projectRecipeHook = undefined;
  });
  const withHook = await readPriorFamilyProof(child, 2);
  assert.equal(withHook?.hasRecipe, true);
  assert.equal(withHook?.canReplay, true);
});
