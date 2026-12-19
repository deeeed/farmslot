import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { CLI_HANG_MS } from '../../test/helpers/project-doctor.js';
import {
  callPublic,
  packageRoot,
  runFixture,
  standaloneRun,
} from '../../test/helpers/recipe-command.js';

test('public run refuses proof without plan before provider construction', (t) => {
  const { root, file } = runFixture(t);
  const result = callPublic(root, [file, '--proof'], 'run');
  assert.notEqual(result.status, 0);
  const output = JSON.parse(result.stdout);
  assert.equal(output.error.code, 'CLI_INVALID_OPTION_VALUE');
  assert.match(output.error.message, /--proof requires --plan/u);
  assert.equal(fs.existsSync(path.join(root, 'artifacts/factory.json')), false);
  assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
});

test('public JSONL retains artifact paths when the host closes successfully', (t) => {
  const { root, file } = runFixture(t);
  const result = callPublic(root, [file, '--json-stream'], 'run');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const events = result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(events.filter((event) => event.event === 'complete').length, 1);
  assert.equal(events.filter((event) => event.event === 'error').length, 0);
  const complete = events.at(-1);
  assert.equal(complete.status, 'pass');
  for (const key of ['artifactManifestPath', 'tracePath', 'summaryPath', 'reportPath'])
    assert.ok(fs.statSync(complete[key]).isFile(), `${key} was retained`);
  assert.equal(fs.readFileSync(path.join(root, 'artifacts/finalized'), 'utf8'), 'yes');
});

for (const mode of ['list', 'invalid recipe'] as const) {
  test(`public JSONL closes once when ${mode} refusal and finalization fail`, (t) => {
    const { root, file } = runFixture(t);
    if (mode === 'invalid recipe') {
      const document = JSON.parse(fs.readFileSync(file, 'utf8'));
      delete document.workflow.nodes.effect.cmd;
      fs.writeFileSync(file, JSON.stringify(document));
    }
    const result = callPublic(
      root,
      [...(mode === 'list' ? ['--list'] : [file]), '--json-stream', '--finalize-fail'],
      'run',
    );
    assert.notEqual(result.status, 0);
    const events = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(events.filter((event) => event.event === 'error').length, 1);
    assert.equal(events.filter((event) => event.event === 'complete').length, 1);
    assert.equal(events.at(-1).status, 'fail');
    assert.equal(events.at(-1).exitCode, result.status);
    assert.ok(events.some((event) => event.error?.message === 'finalization failed'));
    assert.match(
      result.stderr,
      mode === 'list' ? /JSON_STREAM_UNSUPPORTED_MODE/u : /RECIPE_VALIDATION_FAILED/u,
    );
    assert.equal(fs.readFileSync(path.join(root, 'artifacts/finalized'), 'utf8'), 'yes');
    assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
  });
}

test('public run JSONL reports finalizer failure once after the command effect', (t) => {
  const { root, file } = runFixture(t);
  const result = callPublic(root, [file, '--json-stream', '--finalize-fail'], 'run');
  assert.notEqual(result.status, 0, result.stdout);
  const events = result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(events.filter((event) => event.event === 'complete').length, 1);
  assert.equal(events.filter((event) => event.event === 'error').length, 1);
  assert.equal(events.at(-1).status, 'fail');
  assert.equal(result.status, events.at(-1).exitCode);
  assert.equal(fs.readFileSync(path.join(root, 'artifacts/effect'), 'utf8'), 'checked');
});

for (const [refusal, flags, code, hint] of [
  ['grammar', ['--plna'], 'CLI_UNKNOWN_OPTION', /--plan/u],
  ['binding', [], 'PROJECT_NOT_FOUND', /--project/u],
  [
    'standalone-option',
    ['--library-source', 'unused'],
    'CLI_INVALID_OPTION_VALUE',
    /--library name=path.*--project-root <path> --action-manifest <path> --artifacts-dir <path>/u,
  ],
] as const) {
  test(`public run JSONL preserves ${refusal} refusal guidance before constructing a provider`, (t) => {
    const { root, file } = runFixture(t);
    if (refusal === 'binding') fs.unlinkSync(path.join(root, 'projects/example/project.json'));
    const result = callPublic(root, [file, '--json-stream', ...flags], 'run');
    assert.notEqual(result.status, 0);
    const events = result.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(events.filter((event) => event.event === 'complete').length, 1);
    const errors = events.filter((event) => event.event === 'error');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].error.code, code);
    assert.match(errors[0].error.userAction, hint);
    assert.equal(events.at(-1).status, 'fail');
    assert.equal(result.status, events.at(-1).exitCode);
    assert.equal(fs.existsSync(path.join(root, 'artifacts/factory.json')), false);
    assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
  });
}

test('standalone execution refuses project flags with a preview before any command', (t) => {
  const { root, file } = runFixture(t);
  // callPublic adds --target and --project, which no standalone mode accepts.
  const result = callPublic(root, [file, '--project-root', root, '--plan'], 'run');
  assert.notEqual(result.status, 0);
  assert.equal(JSON.parse(result.stdout).error.code, 'CLI_UNKNOWN_OPTION');
  assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
});

function declaredLibraryFixture(t: TestContext) {
  const { root, file } = runFixture(t);
  const library = path.join(root, 'team-library');
  fs.mkdirSync(path.join(library, 'recipes'), { recursive: true });
  fs.copyFileSync(file, path.join(library, 'recipes/library-only.recipe.json'));
  const projectFile = path.join(root, 'projects/example/project.json');
  const project = JSON.parse(fs.readFileSync(projectFile, 'utf8'));
  project.recipe.libraries = [
    { name: 'team', source: { projectPath: 'team-library' }, owner: 'example' },
  ];
  fs.writeFileSync(projectFile, JSON.stringify(project));
  return root;
}

test('public run executes a recipe found only in its declared library', (t) => {
  const root = declaredLibraryFixture(t);
  const result = callPublic(root, ['library-only'], 'run');
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fs.readFileSync(path.join(root, 'artifacts/effect'), 'utf8'), 'checked');
  const output = JSON.parse(result.stdout);
  const summary = JSON.parse(fs.readFileSync(output.result.summaryPath, 'utf8'));
  assert.ok(
    summary.recipeLibraries.sources.some((source: { name: string }) => source.name === 'team'),
  );
});

for (const flag of ['--list', '--describe'] as const) {
  test(`public run ${flag} uses the declared library`, (t) => {
    const root = declaredLibraryFixture(t);
    const result = callPublic(root, flag === '--list' ? [flag] : ['library-only', flag], 'run');
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /library-only/u);
    assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
  });
}

for (const mode of ['describe', 'plan', 'run', 'untrusted'] as const) {
  test(`public project ${mode} includes the adjacent task library before declared libraries`, (t) => {
    const root = declaredLibraryFixture(t);
    const task = path.join(root, 'task');
    const localRecipes = path.join(task, 'recipe-library/recipes');
    fs.mkdirSync(localRecipes, { recursive: true });
    const child = JSON.parse(fs.readFileSync(path.join(root, 'recipe.json'), 'utf8'));
    child.workflow.nodes.effect.cmd = 'printf local > artifacts/effect';
    const childName = mode === 'plan' || mode === 'describe' ? 'task-only' : 'library-only';
    fs.writeFileSync(path.join(localRecipes, `${childName}.recipe.json`), JSON.stringify(child));
    const file = path.join(task, 'recipe.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
        description: 'Run a child recipe from the task library.',
        workflow: {
          entry: 'child',
          nodes: {
            child: {
              action: 'call',
              ref: childName,
              intent: 'Use the task recipe before the declared recipe of the same name',
              next: 'done',
            },
            done: { action: 'end', status: 'pass' },
          },
        },
      }),
    );
    const manifestPath = path.join(root, 'projects/example/manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.actions.call = {
      description: 'Run a child recipe.',
      examples: [{ action: 'call', ref: childName, intent: 'Run the child recipe', next: 'done' }],
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const flags =
      mode === 'plan' || mode === 'describe'
        ? [`--${mode}`]
        : mode === 'untrusted'
          ? ['--source-trust', 'untrusted', '--source-kind', 'task']
          : [];
    const result = callPublic(root, [file, ...flags], 'run');
    const output = JSON.parse(result.stdout);
    if (mode === 'untrusted') {
      assert.notEqual(result.status, 0);
      assert.equal(output.error.code, 'RECIPE_TRUST_REQUIRED');
      assert.ok(
        output.error.details.blocked.some(
          (node: { action: string; source: string }) =>
            node.action === 'command' && node.source === 'task',
        ),
        JSON.stringify(output.error.details.blocked),
      );
      assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
      return;
    }
    assert.equal(result.status, 0, result.stderr || result.stdout);
    if (mode === 'describe') {
      assert.deepEqual(output.recipe.unresolvedRecipes, []);
      assert.ok(output.recipe.nestedRecipes.includes(childName));
      assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
      return;
    }
    assert.equal(output.status, 'pass');
    if (mode === 'plan') {
      assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
    } else {
      assert.equal(fs.readFileSync(path.join(root, 'artifacts/effect'), 'utf8'), 'local');
      const summary = JSON.parse(fs.readFileSync(output.result.summaryPath, 'utf8'));
      const names = summary.recipeLibraries.sources.map((source: { name: string }) => source.name);
      assert.equal(names[0], 'task-local');
      assert.ok(names.indexOf('team') > 0);
    }
  });
}

test('original manifest/artifact invocation preserves the default root and result envelope', (t) => {
  const { root, file } = runFixture(t);
  const recipe = JSON.parse(fs.readFileSync(file, 'utf8'));
  recipe.workflow.nodes.effect.cmd = 'pwd';
  fs.writeFileSync(file, JSON.stringify(recipe));
  const command = standaloneRun(root, file);
  const result = spawnSync(process.execPath, command.args, {
    ...command.options,
    timeout: CLI_HANG_MS,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const output = JSON.parse(result.stdout);
  assert.equal(output.status, 'ok');
  assert.equal(output.data.status, 'pass');
  const trace = JSON.parse(fs.readFileSync(output.data.tracePath, 'utf8'));
  const entries = Array.isArray(trace) ? trace : trace.entries;
  assert.equal(entries[0].output.stdout.trim(), fs.realpathSync(packageRoot));
});

for (const stream of [false, true]) {
  test(`public run keeps one ${stream ? 'JSONL terminal' : 'JSON result'} when refusal and finalization both fail`, (t) => {
    const { root, file } = runFixture(t);
    const result = callPublic(
      root,
      [
        file,
        '--source-trust',
        'untrusted',
        '--source-kind',
        'task',
        '--finalize-fail',
        ...(stream ? ['--json-stream'] : []),
      ],
      'run',
    );
    assert.notEqual(result.status, 0);
    assert.equal(fs.existsSync(path.join(root, 'artifacts/effect')), false);
    assert.equal(fs.readFileSync(path.join(root, 'artifacts/finalized'), 'utf8'), 'yes');
    if (stream) {
      const events = result.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(events.filter((event) => event.event === 'complete').length, 1);
      assert.equal(events.at(-1).status, 'fail');
      assert.equal(events.at(-1).exitCode, result.status);
      assert.equal(events.filter((event) => event.event === 'error').length, 1);
      assert.match(result.stderr, /RECIPE_TRUST_REQUIRED/u);
      assert.ok(events.some((event) => event.error?.message === 'finalization failed'));
    } else {
      const output = JSON.parse(result.stdout);
      assert.equal(output.status, 'error');
      assert.match(output.error.message, /finalization failed/u);
      assert.match(result.stderr, /RECIPE_TRUST_REQUIRED/u);
    }
  });
}
