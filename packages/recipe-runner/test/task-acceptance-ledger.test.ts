import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  type RecipeActionManifestDocument,
} from '@farmslot/protocol';

import { createStandardCoreAdapters } from '../src/adapters/core.js';
import { runRecipeRunnerCli } from '../src/cli/index.js';
import { createRecipeRunner } from '../src/core/runner.js';
import { setDerivedClaims, TaskAcceptanceRefusal } from '../src/core/task-acceptance-ledger.js';

const manifest: RecipeActionManifestDocument = {
  $schema: RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  actions: {
    command: {
      description: 'Run a shell command.',
      schema: {
        type: 'object',
        properties: { cmd: { type: 'string' } },
        required: ['cmd'],
        additionalProperties: false,
      },
      examples: [{ action: 'command', cmd: 'printf ok', intent: 'Observe output.', next: 'done' }],
    },
    assert_output: {
      description: 'Assert command output.',
      schema: {
        type: 'object',
        properties: { source: { type: 'string' }, contains: { type: 'string' } },
        required: ['source', 'contains'],
        additionalProperties: false,
      },
      examples: [
        {
          action: 'assert_output',
          source: 'observe',
          contains: 'ok',
          intent: 'Check observed output.',
          next: 'done',
        },
      ],
    },
    end: { description: 'Finish.', examples: [{ action: 'end', status: 'pass' }] },
  },
};

async function createTaskFixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'runner-ledger-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const taskDir = path.join(root, 'tasks', 'feat-1');
  await mkdir(path.join(taskDir, 'inputs'), { recursive: true });
  await mkdir(path.join(taskDir, 'artifacts'), { recursive: true });
  await writeFile(
    path.join(taskDir, 'inputs', 'handoff.json'),
    JSON.stringify({
      attemptId: 'run-ledger-1',
      project: 'example',
      flow: 'dev',
      task: {
        acceptanceCriteria: ['The probe prints ready.'],
      },
    }),
  );
  const recipe = {
    $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
    proofTargets: [{ id: 'AC-1', claim: 'The probe prints ready.', proofMode: 'state' }],
    workflow: {
      entry: 'observe',
      nodes: {
        observe: {
          action: 'command',
          cmd: 'printf ready',
          intent: 'Run the live probe.',
          next: 'verify',
        },
        verify: {
          action: 'assert_output',
          source: 'observe',
          contains: 'ready',
          intent: 'Confirm the probe printed ready.',
          proves: ['AC-1'],
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      },
    },
  };
  const recipePath = path.join(taskDir, 'artifacts', 'recipe.json');
  const manifestPath = path.join(root, 'manifest.json');
  await writeFile(recipePath, `${JSON.stringify(recipe, null, 2)}\n`);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { root, taskDir, recipePath, manifestPath, recipe };
}

test('direct createRecipeRunner.run writes the task acceptance ledger when RECIPE_TASK_DIR is bound', async (t) => {
  const { root, taskDir, recipePath } = await createTaskFixture(t);
  const attemptDir = path.join(taskDir, 'artifacts', 'recipe-runs', 'attempt-1');
  const runner = createRecipeRunner({
    actionManifest: manifest,
    adapters: createStandardCoreAdapters({ actions: ['command', 'assert_output', 'end'] }),
    defaultSource: { kind: 'operator', trust: 'trusted', name: 'project-runner' },
  });

  const result = await runner.run({
    projectRoot: root,
    artifactsDir: attemptDir,
    recipePath,
    env: { ...process.env, RECIPE_TASK_DIR: taskDir, FARMSLOT_RECIPE_UNBOUND: undefined },
  });
  assert.equal(result.status, 'pass');

  const ledgerPath = path.join(taskDir, 'artifacts', 'acceptance-status.json');
  const pointerPath = path.join(taskDir, 'artifacts', 'latest-valid-recipe-run.json');
  assert.equal(existsSync(ledgerPath), true, 'task acceptance ledger must be written');
  assert.equal(existsSync(pointerPath), true, 'latest-valid-recipe-run pointer must be written');

  const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
  assert.equal(ledger.schemaVersion, 2);
  assert.equal(ledger.criteria.length, 1);
  assert.equal(ledger.criteria[0].id, 'AC-1');
  assert.equal(ledger.criteria[0].verdict, 'proven');
  assert.deepEqual(ledger.criteria[0].evidence, ['artifacts/recipe-runs/attempt-1/trace.json']);

  const pointer = JSON.parse(await readFile(pointerPath, 'utf8'));
  assert.equal(pointer.relativeArtifactRoot, 'recipe-runs/attempt-1');
});

test('recipe-runner CLI run honors RECIPE_TASK_DIR without --artifacts-dir and updates task ledger', async (t) => {
  const { root, taskDir, recipePath, manifestPath } = await createTaskFixture(t);
  const savedTask = process.env.RECIPE_TASK_DIR;
  const savedUnbound = process.env.FARMSLOT_RECIPE_UNBOUND;
  process.env.RECIPE_TASK_DIR = taskDir;
  delete process.env.FARMSLOT_RECIPE_UNBOUND;
  t.after(() => {
    if (savedTask === undefined) delete process.env.RECIPE_TASK_DIR;
    else process.env.RECIPE_TASK_DIR = savedTask;
    if (savedUnbound === undefined) delete process.env.FARMSLOT_RECIPE_UNBOUND;
    else process.env.FARMSLOT_RECIPE_UNBOUND = savedUnbound;
  });

  await runRecipeRunnerCli([
    'run',
    recipePath,
    '--action-manifest',
    manifestPath,
    '--project-root',
    root,
  ]);

  const ledgerPath = path.join(taskDir, 'artifacts', 'acceptance-status.json');
  const pointerPath = path.join(taskDir, 'artifacts', 'latest-valid-recipe-run.json');
  assert.equal(existsSync(ledgerPath), true);
  assert.equal(existsSync(pointerPath), true);
  const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
  assert.equal(ledger.criteria[0].verdict, 'proven');
});

test('unbound and non-selectable scratch runs do not mutate the task acceptance ledger', async (t) => {
  const { root, taskDir, recipePath } = await createTaskFixture(t);
  const runner = createRecipeRunner({
    actionManifest: manifest,
    adapters: createStandardCoreAdapters({ actions: ['command', 'assert_output', 'end'] }),
    defaultSource: { kind: 'operator', trust: 'trusted', name: 'project-runner' },
  });

  // Baseline/scratch attempt outside artifacts/recipe-runs/<attempt> must not touch the task ledger.
  await runner.run({
    projectRoot: root,
    artifactsDir: path.join(taskDir, 'artifacts', 'recipe-baseline-run'),
    recipePath,
    env: { ...process.env, RECIPE_TASK_DIR: taskDir, FARMSLOT_RECIPE_UNBOUND: undefined },
  });
  assert.equal(existsSync(path.join(taskDir, 'artifacts', 'acceptance-status.json')), false);

  // Unbound run inside recipe-runs must not touch the task ledger either.
  await runner.run({
    projectRoot: root,
    artifactsDir: path.join(taskDir, 'artifacts', 'recipe-runs', 'unbound-attempt'),
    recipePath,
    env: { ...process.env, RECIPE_TASK_DIR: taskDir, FARMSLOT_RECIPE_UNBOUND: '1' },
  });
  assert.equal(existsSync(path.join(taskDir, 'artifacts', 'acceptance-status.json')), false);
});

test('partial --stop-after-node run preserves prior full acceptance ledger and pointer', async (t) => {
  const { root, taskDir, recipePath } = await createTaskFixture(t);
  const runner = createRecipeRunner({
    actionManifest: manifest,
    adapters: createStandardCoreAdapters({ actions: ['command', 'assert_output', 'end'] }),
    defaultSource: { kind: 'operator', trust: 'trusted', name: 'project-runner' },
  });

  const fullResult = await runner.run({
    projectRoot: root,
    artifactsDir: path.join(taskDir, 'artifacts', 'recipe-runs', 'full-attempt'),
    recipePath,
    env: { ...process.env, RECIPE_TASK_DIR: taskDir, FARMSLOT_RECIPE_UNBOUND: undefined },
  });
  assert.equal(fullResult.status, 'pass');

  const ledgerPath = path.join(taskDir, 'artifacts', 'acceptance-status.json');
  const pointerPath = path.join(taskDir, 'artifacts', 'latest-valid-recipe-run.json');
  const fullLedgerBytes = await readFile(ledgerPath, 'utf8');
  const fullPointerBytes = await readFile(pointerPath, 'utf8');

  const partialResult = await runner.run({
    projectRoot: root,
    artifactsDir: path.join(taskDir, 'artifacts', 'recipe-runs', 'partial-attempt'),
    recipePath,
    stopAfterNode: 'observe',
    env: { ...process.env, RECIPE_TASK_DIR: taskDir, FARMSLOT_RECIPE_UNBOUND: undefined },
  });
  assert.equal(partialResult.status, 'pass');
  const partialSummary = JSON.parse(await readFile(partialResult.summaryPath, 'utf8'));
  assert.equal(partialSummary.stopAfterNode, 'observe');

  assert.equal(
    await readFile(ledgerPath, 'utf8'),
    fullLedgerBytes,
    'partial run must not overwrite full acceptance ledger',
  );
  assert.equal(
    await readFile(pointerPath, 'utf8'),
    fullPointerBytes,
    'partial run must not move latest-valid-recipe-run pointer',
  );
});

test('bound runner preserves registered review proofMode alongside runtime criteria', async (t) => {
  const { root, taskDir, recipePath } = await createTaskFixture(t);
  await writeFile(
    path.join(taskDir, 'inputs', 'acceptance-registration.json'),
    JSON.stringify({
      schemaVersion: 1,
      generation: 0,
      registration: {
        schemaVersion: 1,
        runId: 'run-ledger-1',
        revision: 1,
        original: [{ id: 'AC-1', text: 'The probe prints ready.' }],
        derived: [
          {
            id: 'AC-2',
            text: 'Code review verifies no double-write.',
            proofMode: 'review',
            source: {
              kind: 'review-comment',
              sourceId: 'comment:1',
              sourceVersion: '1',
              obligationIndex: 0,
            },
          },
        ],
        units: [],
      },
    }),
  );

  const runner = createRecipeRunner({
    actionManifest: manifest,
    adapters: createStandardCoreAdapters({ actions: ['command', 'assert_output', 'end'] }),
    defaultSource: { kind: 'operator', trust: 'trusted', name: 'project-runner' },
  });
  const result = await runner.run({
    projectRoot: root,
    artifactsDir: path.join(taskDir, 'artifacts', 'recipe-runs', 'review-attempt'),
    recipePath,
    env: { ...process.env, RECIPE_TASK_DIR: taskDir, FARMSLOT_RECIPE_UNBOUND: undefined },
  });
  assert.equal(result.status, 'pass');

  const ledgerPath = path.join(taskDir, 'artifacts', 'acceptance-status.json');
  const pointerPath = path.join(taskDir, 'artifacts', 'latest-valid-recipe-run.json');
  assert.equal(existsSync(ledgerPath), true, 'task ledger must be written with review criterion');
  assert.equal(existsSync(pointerPath), true, 'pointer must be written with review criterion');

  const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
  const ac1 = ledger.criteria.find((row: { id: string }) => row.id === 'AC-1');
  const ac2 = ledger.criteria.find((row: { id: string }) => row.id === 'AC-2');
  assert.equal(ac1?.verdict, 'proven');
  assert.equal(ac1?.proofMode, 'state');
  assert.equal(ac2?.proofMode, 'review');
  assert.equal(ac2?.verdict, 'awaiting-review');
});

test('the shared task writer refuses evidence outside the task dir and unknown claims', async (t) => {
  const { taskDir } = await createTaskFixture(t);
  const row = (id: string, evidence: string) => ({
    id,
    text: 'The probe prints ready.',
    proofMode: 'state',
    verdict: 'proven',
    evidence: [evidence],
    recipeNodes: ['verify'],
  });
  const claims = (...criteria: ReturnType<typeof row>[]) => ({
    schemaVersion: 2,
    recipeRunId: 'exec-refusal',
    criteria,
  });
  for (const [candidate, pattern] of [
    [claims(row('AC-1', '../escape.json')), /stay inside the task dir/],
    [claims(row('AC-1', '/etc/passwd')), /relative to the task dir/],
    [claims(row('AC-1', 'artifacts/missing.json')), /does not exist/],
    [
      claims(row('AC-1', 'artifacts/recipe.json'), row('AC-9', 'artifacts/recipe.json')),
      /Unknown task claim AC-9/,
    ],
  ] as const) {
    assert.throws(
      () => setDerivedClaims(taskDir, candidate),
      (error) => error instanceof TaskAcceptanceRefusal && pattern.test(error.message),
    );
  }
  assert.equal(existsSync(path.join(taskDir, 'artifacts', 'acceptance-status.json')), false);
});
