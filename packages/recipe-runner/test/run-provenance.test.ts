import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import type { RecipeActionManifestDocument } from '@farmslot/protocol';

import { createStandardCoreAdapters } from '../src/adapters/core.js';
import { readJsonFile } from '../src/core/json.js';
import { createRecipeRunner } from '../src/core/runner.js';
import type { RecipeRunSource } from '../src/core/types.js';

const repoRoot = path.resolve(import.meta.dirname, '../../..');
const fullManifest = (await readJsonFile(
  path.join(repoRoot, 'docs/examples/recipes/farmslot-v1.action-manifest.json'),
)) as RecipeActionManifestDocument;
const manifest: RecipeActionManifestDocument = {
  $schema: fullManifest.$schema,
  actions: Object.fromEntries(
    Object.entries(fullManifest.actions).filter(([action]) =>
      ['command', 'index_artifacts', 'end'].includes(action),
    ),
  ),
};

interface RecipeNode {
  action: string;
  intent?: string;
  [field: string]: unknown;
}

function git(root: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      ...args,
    ],
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  ).trim();
}

async function workspace(t: TestContext): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'run-provenance-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function checkout(root: string): Promise<string> {
  const project = path.join(root, 'project');
  await mkdir(project);
  git(project, 'init', '-q');
  await writeFile(path.join(project, 'tracked.txt'), 'v1\n');
  git(project, 'add', '.');
  git(project, 'commit', '-qm', 'initial');
  return project;
}

/** Runs a linear recipe of the given nodes; each node continues to the next, then `done`. */
async function run(
  projectRoot: string,
  artifactsDir: string,
  steps: RecipeNode[],
  env: Record<string, string> = {},
) {
  const nodes: Record<string, RecipeNode> = {};
  steps.forEach((step, index) => {
    nodes[`step-${index}`] = {
      intent: `Fixture step ${index}`,
      ...step,
      next: index + 1 < steps.length ? `step-${index + 1}` : 'done',
    };
  });
  nodes.done = { action: 'end', status: 'pass' };
  const runner = createRecipeRunner({
    actionManifest: manifest,
    adapters: createStandardCoreAdapters({ actions: ['command', 'index_artifacts'] }),
    defaultSource: { kind: 'operator', trust: 'trusted', name: 'run provenance test' },
  });
  const result = await runner.run({
    recipeDocument: {
      $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
      description: 'Run provenance fixture.',
      workflow: { entry: 'step-0', nodes },
    },
    projectRoot,
    artifactsDir,
    env,
    recordVideo: false,
    recordingReason: 'Provenance fixtures capture no media.',
  });
  return {
    status: result.status,
    invocation: (await readJsonFile(
      path.join(artifactsDir, 'recipe-invocation.json'),
    )) as RecipeRunSource,
    summary: (await readJsonFile(result.summaryPath)) as RecipeRunSource,
    manifest: (await readJsonFile(result.artifactManifestPath)) as {
      artifacts: { path: string; nodeId?: string }[];
    },
    trace: await readFile(result.tracePath, 'utf8'),
  };
}

const noop: RecipeNode = { action: 'command', cmd: 'true' };

test('clean and dirty Git targets stamp sourceCommit and sourceDirty in invocation and summary', async (t) => {
  const root = await workspace(t);
  const project = await checkout(root);
  const head = git(project, 'rev-parse', 'HEAD');
  const clean = await run(project, path.join(root, 'clean'), [noop]);
  assert.equal(clean.status, 'pass');
  assert.deepEqual([clean.invocation.sourceCommit, clean.invocation.sourceDirty], [head, false]);
  assert.deepEqual([clean.summary.sourceCommit, clean.summary.sourceDirty], [head, false]);
  // Checks resolve HEAD in the observed checkout, which may differ from the task's.
  for (const document of [clean.invocation, clean.summary])
    assert.equal(
      path.resolve(await realpath(path.join(root, 'clean')), document.sourceRoot!),
      await realpath(project),
    );

  await writeFile(path.join(project, 'tracked.txt'), 'edited\n');
  const dirty = await run(project, path.join(root, 'dirty'), [noop]);
  assert.deepEqual([dirty.invocation.sourceCommit, dirty.invocation.sourceDirty], [head, true]);
  assert.deepEqual([dirty.summary.sourceCommit, dirty.summary.sourceDirty], [head, true]);
});

test('non-Git targets run as before and record no source fields', async (t) => {
  const root = await workspace(t);
  const project = path.join(root, 'plain');
  await mkdir(project);
  const result = await run(project, path.join(root, 'attempt'), [noop]);
  assert.equal(result.status, 'pass');
  for (const document of [result.invocation, result.summary]) {
    assert.equal('sourceCommit' in document, false);
    assert.equal('sourceDirty' in document, false);
    assert.equal('sourceRoot' in document, false);
  }
});

test('command nodes receive the attempt as RECIPE_ARTIFACTS_DIR and index files from both roots', async (t) => {
  const root = await workspace(t);
  const project = path.join(root, 'project');
  await mkdir(project);
  const artifactsDir = path.join(root, 'attempt');
  const result = await run(
    project,
    artifactsDir,
    [
      {
        action: 'command',
        cmd: 'printf %s "$RECIPE_ARTIFACTS_DIR" > "$RECIPE_ARTIFACTS_DIR/env.txt" && mkdir -p "$RECIPE_ARTIFACTS_DIR/nested" && printf n > "$RECIPE_ARTIFACTS_DIR/nested/absolute.txt" && printf p > project.txt',
      },
      {
        action: 'index_artifacts',
        artifacts: ['env.txt', 'project.txt', path.join(artifactsDir, 'nested/absolute.txt')],
      },
    ],
    // The engine owns the variable; a caller value never redirects proof files.
    { RECIPE_ARTIFACTS_DIR: path.join(root, 'elsewhere') },
  );
  assert.equal(result.status, 'pass', result.trace);
  assert.equal(await readFile(path.join(artifactsDir, 'env.txt'), 'utf8'), artifactsDir);
  assert.equal(await readFile(path.join(artifactsDir, 'project.txt'), 'utf8'), 'p');
  assert.deepEqual(
    result.manifest.artifacts
      .filter((artifact) => artifact.nodeId === 'step-1')
      .map((artifact) => artifact.path),
    ['env.txt', 'project.txt', 'nested/absolute.txt'],
  );
});

test('index_artifacts refuses relative, absolute and symlinked paths outside both roots', async (t) => {
  const root = await workspace(t);
  const project = path.join(root, 'project');
  await mkdir(project);
  const outside = path.join(root, 'outside.txt');
  await writeFile(outside, 'secret\n');
  const cases: [string, RecipeNode[], RegExp][] = [
    [
      'relative',
      [{ action: 'index_artifacts', artifacts: ['../outside.txt'] }],
      /must not escape/u,
    ],
    [
      'absolute',
      [{ action: 'index_artifacts', artifacts: [outside] }],
      /outside the project root and RECIPE_ARTIFACTS_DIR/u,
    ],
    [
      'symlink',
      [
        { action: 'command', cmd: `ln -s '${outside}' "$RECIPE_ARTIFACTS_DIR/link.txt"` },
        { action: 'index_artifacts', artifacts: ['link.txt'] },
      ],
      /resolves outside its root/u,
    ],
  ];
  for (const [name, steps, refusal] of cases) {
    const artifactsDir = path.join(root, name);
    const result = await run(project, artifactsDir, steps);
    assert.equal(result.status, 'fail', name);
    assert.match(result.trace, refusal, name);
    await assert.rejects(readFile(path.join(artifactsDir, 'outside.txt')), { code: 'ENOENT' });
  }
  // A symlink created by a project file is refused the same way.
  await symlink(outside, path.join(project, 'project-link.txt'));
  const linked = await run(project, path.join(root, 'project-link'), [
    { action: 'index_artifacts', artifacts: ['project-link.txt'] },
  ]);
  assert.equal(linked.status, 'fail');
  assert.match(linked.trace, /resolves outside its root/u);
});
