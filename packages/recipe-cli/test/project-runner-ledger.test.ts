import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildHandoffMetadata, builtinTerminalContract } from '@farmslot/agent-runtime';
import {
  RECIPE_ACTION_MANIFEST_SCHEMA_URL,
  type RecipeActionManifestDocument,
} from '@farmslot/protocol';
import {
  commandHelperPaths,
  createRecipeRunner,
  createStandardCoreAdapters,
} from '@farmslot/recipe-runner';

const EXPECTED_HELPER_RULE =
  "A command node's helper path must be a static path relative to the target; tokens ending in .ts/.js/.sh are preflighted as files.";
import { runRecipeRunnerCli } from '@farmslot/recipe-runner/cli';

const require = createRequire(import.meta.url);
const acceptanceCliPath = require.resolve('@farmslot/agent-runtime/scripts/acceptance-cli.cjs');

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
          intent: 'Verify output.',
          next: 'done',
        },
      ],
    },
    end: { description: 'Finish.', examples: [{ action: 'end', status: 'pass' }] },
  },
};

function setupTask(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-ledger-e2e-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const taskDir = path.join(root, 'temp', 'tasks', 'feat-42');
  fs.mkdirSync(path.join(taskDir, 'inputs'), { recursive: true });
  fs.mkdirSync(path.join(taskDir, 'artifacts'), { recursive: true });
  const handoff = buildHandoffMetadata({
    attemptId: 'eng-ledger-run',
    surface: 'test',
    project: 'example',
    flow: 'dev',
    title: 'Project runner acceptance ledger',
    sourceKind: 'text',
    acceptanceCriteria: ['The project runner proves AC-1 via live output.'],
    terminalContract: builtinTerminalContract('dev'),
  });
  fs.writeFileSync(path.join(taskDir, 'inputs', 'handoff.json'), JSON.stringify(handoff));
  const recipe = {
    $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
    proofTargets: [
      { id: 'AC-1', claim: 'The project runner proves AC-1 via live output.', proofMode: 'state' },
    ],
    workflow: {
      entry: 'observe',
      nodes: {
        observe: {
          action: 'command',
          cmd: 'printf verified',
          intent: 'Run project command.',
          next: 'check',
        },
        check: {
          action: 'assert_output',
          source: 'observe',
          contains: 'verified',
          intent: 'Confirm verified output.',
          proves: ['AC-1'],
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      },
    },
  };
  const recipePath = path.join(taskDir, 'artifacts', 'recipe.json');
  const manifestPath = path.join(root, 'manifest.json');
  fs.writeFileSync(recipePath, `${JSON.stringify(recipe, null, 2)}\n`);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { root, taskDir, recipePath, manifestPath };
}

test('project recipe runner with RECIPE_TASK_DIR writes ledger so ac render succeeds', async (t) => {
  const { root, taskDir, recipePath } = setupTask(t);
  const runner = createRecipeRunner({
    actionManifest: manifest,
    adapters: createStandardCoreAdapters({ actions: ['command', 'assert_output', 'end'] }),
    defaultSource: { kind: 'operator', trust: 'trusted', name: 'project-runner' },
  });
  const attemptDir = path.join(taskDir, 'artifacts', 'recipe-runs', 'live-attempt');
  const result = await runner.run({
    projectRoot: root,
    artifactsDir: attemptDir,
    recipePath,
    env: { ...process.env, RECIPE_TASK_DIR: taskDir, FARMSLOT_RECIPE_UNBOUND: undefined },
  });
  assert.equal(result.status, 'pass');

  const rendered = execFileSync(
    process.execPath,
    [acceptanceCliPath, 'render', '--task-dir', taskDir],
    { encoding: 'utf8' },
  );
  assert.match(rendered, /AC-1/);
  assert.match(rendered, /PROVEN/);
  assert.doesNotMatch(rendered, /no acceptance ledger/i);
});

test('recipe-runner CLI run with RECIPE_TASK_DIR writes ledger so ac render succeeds', async (t) => {
  const { root, taskDir, recipePath, manifestPath } = setupTask(t);
  const prevTask = process.env.RECIPE_TASK_DIR;
  const prevUnbound = process.env.FARMSLOT_RECIPE_UNBOUND;
  process.env.RECIPE_TASK_DIR = taskDir;
  delete process.env.FARMSLOT_RECIPE_UNBOUND;
  t.after(() => {
    if (prevTask === undefined) delete process.env.RECIPE_TASK_DIR;
    else process.env.RECIPE_TASK_DIR = prevTask;
    if (prevUnbound === undefined) delete process.env.FARMSLOT_RECIPE_UNBOUND;
    else process.env.FARMSLOT_RECIPE_UNBOUND = prevUnbound;
  });

  await runRecipeRunnerCli([
    'run',
    recipePath,
    '--action-manifest',
    manifestPath,
    '--project-root',
    root,
  ]);

  const rendered = execFileSync(
    process.execPath,
    [acceptanceCliPath, 'render', '--task-dir', taskDir],
    { encoding: 'utf8' },
  );
  assert.match(rendered, /AC-1/);
  assert.match(rendered, /PROVEN/);
  assert.doesNotMatch(rendered, /no acceptance ledger/i);
});

test('commandHelperPaths preflight surfaces the static helper path rule cleanly', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rcmd-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const recipe = {
    $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
    workflow: {
      entry: 'run',
      nodes: {
        run: {
          action: 'command',
          cmd: 'git show HEAD:packages/core/src/index.ts',
          intent: 'Read git ref.',
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      },
    },
  };
  assert.throws(
    () => commandHelperPaths(recipe, root),
    (error: unknown) => error instanceof Error && error.message.includes(EXPECTED_HELPER_RULE),
  );
});
