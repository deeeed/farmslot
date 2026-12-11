import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { prettierCheckIgnoreProblems } from './lib/prettier-ignore-path.mjs';
import { monolithicCommands } from './full-ci-commands.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const ROOT_IGNORE = 'node_modules/\ndist/\n**/dist/\n';

const check = (scripts, files = {}) =>
  prettierCheckIgnoreProblems({
    workspaceDir: 'packages/x',
    scripts,
    readIgnore: (file) => ({ '.prettierignore': ROOT_IGNORE, ...files })[file],
  });

test('every script that runs prettier --check must read an ignore file covering dist/', () => {
  const problems = check({
    'format:check': 'prettier --check --ignore-path ../../.prettierignore .',
    quality: 'prettier --check . && eslint "src/**/*.ts" && yarn test',
    lint: 'prettier -c --ignore-path ../.prettierignore src',
  });
  assert.equal(problems.length, 2);
  assert.match(problems[0], /script "quality" runs `prettier --check \.`/);
  assert.match(problems[1], /script "lint"/);
  assert.deepEqual(
    check({
      quality: 'yarn format:check && eslint .',
      'format:check': 'prettier --check --ignore-path=../../.prettierignore .',
      format: 'prettier --write .',
      other: 'biome format .',
    }),
    [],
  );
});

test("a workspace's own ignore file covering dist/ is accepted, explicit or default", () => {
  const own = { 'packages/x/.prettierignore': '.omc/\n/dist/**\n' };
  assert.deepEqual(check({ q: 'prettier --check --ignore-path .prettierignore .' }, own), []);
  assert.deepEqual(check({ q: 'prettier --check --ignore-unknown .' }, own), []);
  assert.deepEqual(check({ q: 'prettier --check .' }, { 'packages/x/.gitignore': 'dist\n' }), []);
  const bare = { 'packages/x/.prettierignore': '.omc/\n' };
  assert.equal(check({ q: 'prettier --check --ignore-path .prettierignore .' }, bare).length, 1);
  assert.equal(check({ q: 'prettier --check .' }, bare).length, 1);
});

test('every prettier --check task in the Full CI plan reads an ignore file covering dist/', () => {
  const readIgnore = (relativePath) => {
    const absolute = path.join(repoRoot, relativePath);
    return existsSync(absolute) ? readFileSync(absolute, 'utf8') : undefined;
  };
  const checks = monolithicCommands(repoRoot).filter((task) =>
    /\bprettier\b.*--check/.test(task.command),
  );
  assert.ok(checks.length > 0);
  for (const task of checks) {
    const cwdFlag = task.words.indexOf('--cwd');
    const workspaceDir = path.join(task.cwd, cwdFlag >= 0 ? task.words[cwdFlag + 1] : '.');
    const scripts = { [task.label ?? task.command]: task.command };
    assert.deepEqual(prettierCheckIgnoreProblems({ workspaceDir, scripts, readIgnore }), []);
  }
});
