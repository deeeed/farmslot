import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { commandHelperPaths } from '../src/core/command-helper-paths.js';

const EXPECTED_RULE =
  "A command node's helper path must be a static path relative to the target; tokens ending in .ts/.js/.sh (plus .mjs/.cjs/.jsx/.tsx/.py) are preflighted as files.";

function recipeWithCommand(cmd: string) {
  return {
    $schema: 'https://farmslot.io/schemas/recipe-v1.schema.json',
    workflow: {
      entry: 'run',
      nodes: {
        run: { action: 'command', cmd, intent: 'Run check.', next: 'done' },
        done: { action: 'end', status: 'pass' },
      },
    },
  };
}

test('commandHelperPaths accepts valid static relative helper paths and non-helper commands', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rcmd-valid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'scripts'), { recursive: true });
  const shFile = path.join(root, 'scripts', 'check.sh');
  const mjsFile = path.join(root, 'scripts', 'probe.mjs');
  await writeFile(shFile, '#!/bin/sh\necho ok\n');
  await writeFile(mjsFile, 'console.log("ok");\n');

  assert.deepEqual(commandHelperPaths(recipeWithCommand('bash scripts/check.sh'), root), [shFile]);
  assert.deepEqual(commandHelperPaths(recipeWithCommand('node scripts/probe.mjs --flag'), root), [
    mjsFile,
  ]);
  assert.deepEqual(commandHelperPaths(recipeWithCommand('echo "$(git rev-parse HEAD)"'), root), []);
  assert.deepEqual(commandHelperPaths(recipeWithCommand('node -e "console.log(1)"'), root), []);
});

test('commandHelperPaths names the static-path rule for $(...) shell interpolation', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rcmd-dyn-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  for (const cmd of [
    '$(git rev-parse --show-toplevel)/scripts/check.sh',
    'bash "$(git rev-parse --show-toplevel)/scripts/check.sh"',
    'node ${REPO_ROOT}/scripts/probe.js',
  ]) {
    assert.throws(
      () => commandHelperPaths(recipeWithCommand(cmd), root),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(
          error.message.includes(EXPECTED_RULE),
          `expected rule in message for ${cmd}, got: ${error.message}`,
        );
        return true;
      },
    );
  }
});

test('commandHelperPaths names the static-path rule for git show ref:path and missing package-relative .ts files', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rcmd-miss-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  for (const cmd of [
    'git show HEAD:packages/core/src/index.ts',
    'yarn vitest run src/foo.test.ts',
    'bash scripts/missing.sh',
  ]) {
    assert.throws(
      () => commandHelperPaths(recipeWithCommand(cmd), root),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(
          error.message.includes(EXPECTED_RULE),
          `expected rule in message for ${cmd}, got: ${error.message}`,
        );
        return true;
      },
    );
  }
});

test('commandHelperPaths names the static-path rule when a helper path is a symlink', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'rcmd-link-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'real.sh');
  const link = path.join(root, 'link.sh');
  await writeFile(target, '#!/bin/sh\necho ok\n');
  await symlink(target, link);

  assert.throws(
    () => commandHelperPaths(recipeWithCommand('bash link.sh'), root),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes(EXPECTED_RULE), error.message);
      return true;
    },
  );
});
