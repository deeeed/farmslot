import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { type RecipeClaimDeclaration } from '@farmslot/protocol';

import { lintRecipe } from '../src/lint.js';

const repoRoot = path.resolve(import.meta.dirname, '../../..');
const manifest = path.join(repoRoot, 'docs/examples/recipes/farmslot-v1.action-manifest.json');
const criteria = ['The run records its source commit.', 'Lint reports drifting claims.'];

interface FixtureNode {
  action: string;
  [field: string]: unknown;
}

async function workspace(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'recipe-lint-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = path.join(root, 'task');
  await mkdir(path.join(task, 'inputs'), { recursive: true });
  await writeFile(
    path.join(task, 'inputs/handoff.json'),
    JSON.stringify({ task: { acceptanceCriteria: criteria } }),
  );
  return root;
}

async function recipe(
  root: string,
  name: string,
  nodes: Record<string, FixtureNode>,
  proofTargets?: RecipeClaimDeclaration[],
): Promise<string> {
  const file = path.join(root, `${name}.json`);
  const ids = Object.keys(nodes);
  await writeFile(
    file,
    JSON.stringify({
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      description: `Lint fixture ${name}.`,
      ...(proofTargets ? { proofTargets } : {}),
      workflow: {
        entry: ids[0],
        nodes: {
          ...Object.fromEntries(
            ids.map((id, index) => [
              id,
              { intent: `Fixture node ${id}`, ...nodes[id], next: ids[index + 1] ?? 'done' },
            ]),
          ),
          done: { action: 'end', status: 'pass' },
        },
      },
    }),
  );
  return file;
}

const errors = (result: Awaited<ReturnType<typeof lintRecipe>>, prefix = '') =>
  result.findings.filter(
    (finding) => finding.severity === 'error' && finding.code.startsWith(prefix),
  );

test('a valid recipe passes against its task without running any node', async (t) => {
  const root = await workspace(t);
  const sentinel = path.join(root, 'executed.txt');
  const file = await recipe(
    root,
    'valid',
    {
      open: { action: 'ui.navigate', target: '#fleet' },
      write: {
        action: 'command',
        cmd: `node -e 'require("fs").writeFileSync(process.argv[1], "it'\\''s")' '${sentinel}' && echo "done" # it's fine`,
      },
      heredoc: { action: 'command', cmd: "cat <<'EOF' > notes.txt\ndon't parse me\nEOF\necho ok" },
      check: { action: 'assert_output', source: 'write', contains: '', proves: ['AC-1'] },
    },
    [{ id: 'AC-1', claim: criteria[0]! }],
  );
  const result = await lintRecipe({
    recipePath: file,
    actionManifestPath: manifest,
    taskDir: path.join(root, 'task'),
  });
  assert.deepEqual(errors(result), []);
  assert.equal(result.status, 'valid');
  assert.equal(existsSync(sentinel), false, 'lint never executes command nodes');
});

test('a claim that drifts from the registered criterion fails with the exact texts', async (t) => {
  const root = await workspace(t);
  const file = await recipe(root, 'drift', { run: { action: 'command', cmd: 'true' } }, [
    { id: 'AC-2', claim: 'Lint reports drifted claims.' },
    { id: 'AC-3', claim: 'Not registered.' },
    // The runner compares any target whose id the task registers, whatever its kind.
    { id: 'ac1', kind: 'qa-check', claim: 'The run records a commit.' },
    { id: 'QA-1', kind: 'qa-check', claim: 'Unregistered QA checks are allowed.' },
  ]);
  const result = await lintRecipe({ recipePath: file, taskDir: path.join(root, 'task') });
  assert.equal(result.status, 'invalid');
  const [mismatch, unregistered, qaMismatch, ...rest] = errors(result, 'recipe.claim_');
  assert.equal(mismatch?.code, 'recipe.claim_mismatch');
  assert.equal(mismatch?.path, 'proofTargets[0].claim');
  assert.match(mismatch!.message, /at character 19/u);
  assert.match(mismatch!.message, /- Registered: "Lint reports drifting claims\."/u);
  assert.match(mismatch!.message, /\+ Supplied: "Lint reports drifted claims\."/u);
  assert.equal(unregistered?.code, 'recipe.claim_unregistered');
  assert.match(unregistered!.message, /Registered: AC-1, AC-2/u);
  assert.equal(qaMismatch?.path, 'proofTargets[2].claim');
  assert.match(qaMismatch!.message, /^Claim AC-1 differs/u);
  assert.deepEqual(rest, []);
});

test('broken node -e payloads and unbalanced quotes fail per node', async (t) => {
  const root = await workspace(t);
  const file = await recipe(root, 'quotes', {
    reopened: { action: 'command', cmd: "node -e 'console.log('done')'" },
    split: { action: 'command', cmd: "node -e 'console.log('proof written')'" },
    syntax: { action: 'command', cmd: "node -e 'const x = ;'" },
    single: { action: 'command', cmd: "echo 'it's broken'" },
    double: { action: 'command', cmd: 'echo "artifacts at $RECIPE_ARTIFACTS_DIR' },
    expanded: { action: 'command', cmd: 'node -e "$SCRIPT" && node -p "{{params.value}} + 1"' },
    scriptFlag: { action: 'command', cmd: "node --no-warnings tool.js -e 'not( javascript'" },
    // --import consumes "tsx"; the payload after it is still node's.
    importEval: {
      action: 'command',
      cmd: "node --import tsx --input-type=module -e 'const x = ;'",
    },
    // node is an argument here, not the program.
    echoNode: { action: 'command', cmd: "echo node -e 'this is plain text'" },
    nextLine: { action: 'command', cmd: "true\nNODE_OPTIONS=--no-warnings node -p 'x y'" },
    // The unquoted NAME= prefix makes these assignments, whatever their values.
    quotedAssignment: { action: 'command', cmd: `NODE_OPTIONS="--no-warnings" node -e 'x y'` },
    quotedAssignmentEcho: {
      action: 'command',
      cmd: `NODE_OPTIONS="--no-warnings" echo node -e 'plain text'`,
    },
  });
  const result = await lintRecipe({ recipePath: file });
  assert.deepEqual(
    errors(result, 'recipe.command_').map((finding) => [finding.path, finding.code]),
    [
      ['workflow.nodes.reopened.cmd', 'recipe.command_eval_payload'],
      ['workflow.nodes.split.cmd', 'recipe.command_eval_payload'],
      ['workflow.nodes.syntax.cmd', 'recipe.command_eval_payload'],
      ['workflow.nodes.single.cmd', 'recipe.command_unbalanced_quote'],
      ['workflow.nodes.double.cmd', 'recipe.command_unbalanced_quote'],
      ['workflow.nodes.importEval.cmd', 'recipe.command_eval_payload'],
      ['workflow.nodes.nextLine.cmd', 'recipe.command_eval_payload'],
      ['workflow.nodes.quotedAssignment.cmd', 'recipe.command_eval_payload'],
    ],
  );
  const [reopened, split, , single] = errors(result, 'recipe.command_');
  assert.match(reopened!.message, /ends its single quote before "done"/u);
  assert.match(split!.message, /node receives "console\.log\(proof"/u);
  assert.match(single!.message, /unterminated single quote opened at line 1, column 18/u);
});

test('schema and action-manifest findings stay in the lint result', async (t) => {
  const root = await workspace(t);
  const file = await recipe(root, 'manifest', { teleport: { action: 'ui.teleport' } });
  const result = await lintRecipe({ recipePath: file, actionManifestPath: manifest });
  assert.equal(result.status, 'invalid');
  assert.ok(
    errors(result).some(
      (finding) =>
        finding.code === 'recipe.action_not_declared_by_manifest' &&
        finding.path === 'workflow.nodes.teleport.action',
    ),
  );
});

test('a target reusing a registered id with another kind fails even with the exact text', async (t) => {
  const root = await workspace(t);
  const file = await recipe(root, 'kind', { run: { action: 'command', cmd: 'true' } }, [
    { id: 'AC-1', kind: 'qa-check', claim: criteria[0]! },
  ]);
  const result = await lintRecipe({ recipePath: file, taskDir: path.join(root, 'task') });
  const [conflict, ...rest] = errors(result, 'recipe.claim_');
  assert.equal(conflict?.path, 'proofTargets[0].kind');
  assert.match(conflict!.message, /registered acceptance criterion; a qa-check target/u);
  assert.deepEqual(rest, []);
});

test('required runtime parameters are left to the run; names and the document are still checked', async (t) => {
  const root = await workspace(t);
  const file = path.join(root, 'params.json');
  const document = {
    $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
    description: 'Lint fixture with a required runtime parameter.',
    paramsSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['notification_id'],
      properties: { notification_id: { type: 'string' } },
    },
    workflow: {
      entry: 'show',
      nodes: {
        show: {
          action: 'command',
          intent: 'Uses the runtime parameter',
          cmd: 'echo {{params.notification_id}}',
          next: 'done',
        },
        done: { action: 'end', status: 'pass' },
      },
    },
  };
  await writeFile(file, JSON.stringify(document));
  assert.deepEqual(
    errors(await lintRecipe({ recipePath: file, actionManifestPath: manifest })),
    [],
  );
  document.workflow.nodes.show.cmd = 'echo {{params.notificaton_id}}';
  await writeFile(file, JSON.stringify(document));
  const [typo, ...others] = errors(
    await lintRecipe({ recipePath: file, actionManifestPath: manifest }),
  );
  assert.match(typo!.message, /\{\{params\.notificaton_id\}\} names no parameter declared/u);
  assert.deepEqual(others, []);
  // Without paramsSchema a recipe accepts no parameters, so any reference fails every run.
  const schemaFree = await recipe(root, 'schema-free', {
    show: { action: 'command', cmd: 'echo {{params.name}}' },
  });
  const [unaccepted] = errors(await lintRecipe({ recipePath: schemaFree }));
  assert.match(unaccepted!.message, /\{\{params\.name\}\} names no parameter declared/u);
  document.workflow.nodes.show.cmd = 'echo {{params.notification_id}}';
  document.workflow.nodes.show.next = 'missing';
  await writeFile(file, JSON.stringify(document));
  assert.notDeepEqual(
    errors(await lintRecipe({ recipePath: file, actionManifestPath: manifest })),
    [],
    'graph errors are still reported',
  );
});

test('a supplied manifest whose JSON value is null or false is invalid', async (t) => {
  const root = await workspace(t);
  const file = await recipe(root, 'falsy', { run: { action: 'command', cmd: 'true' } });
  for (const value of ['null', 'false']) {
    const manifestFile = path.join(root, `manifest-${value}.json`);
    await writeFile(manifestFile, value);
    const result = await lintRecipe({ recipePath: file, actionManifestPath: manifestFile });
    assert.equal(result.status, 'invalid', `manifest ${value}`);
  }
});
