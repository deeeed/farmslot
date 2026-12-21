import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { formatCheckCommand } from './format.mjs';
import { GIT_LOCATION_ENV } from './run-tsx-tests.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const UNFORMATTED = 'export const  value={a:1}\n';
const FORMATTED = 'export const value = { a: 1 };\n';
const NODE_FILE = 'services/node/src/changed.ts';

/** A small checkout with this repository's own scripts, package commands and ignore rules. */
function checkout(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'format-scope-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // A git hook's repository location would send the fixture's commits to the real checkout.
  const env = { ...process.env };
  for (const key of GIT_LOCATION_ENV) delete env[key];
  const run = (command, args, input = '') =>
    spawnSync(command, args, {
      cwd: root,
      encoding: 'utf8',
      input,
      timeout: 60_000,
      env,
    });
  const git = (...args) => {
    const identity = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false'];
    const result = run('git', [...identity, '-c', 'core.hooksPath=/dev/null', ...args]);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (file, content) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  for (const file of [
    'package.json',
    'apps/command-center/package.json',
    '.gitignore',
    '.prettierignore',
    '.prettierrc.json',
  ])
    write(file, readFileSync(path.join(repo, file), 'utf8'));
  for (const script of ['format.mjs', 'prepush-quality.mjs', 'lib'])
    cpSync(path.join(repo, 'scripts/quality', script), path.join(root, 'scripts/quality', script), {
      recursive: true,
    });
  symlinkSync(path.join(repo, 'node_modules'), path.join(root, 'node_modules'));
  write(NODE_FILE, FORMATTED);
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'change');
  /** The command a package.json script holds, run by the shell as yarn runs it. */
  const script = (workspace, name, input, args = []) => {
    const { scripts } = JSON.parse(
      readFileSync(path.join(root, workspace, 'package.json'), 'utf8'),
    );
    return run('sh', ['-c', `cd "${workspace}" && ${scripts[name]} "$@"`, 'sh', ...args], input);
  };
  return { root, git, write, script };
}

for (const workspace of ['.', 'apps/command-center'])
  test(`format:check in ${workspace} checks every workspace and skips ignored output`, (t) => {
    const { root, write, script } = checkout(t);
    // Built and ignored files are never checked; new files are, before they are committed.
    write('packages/protocol/dist/built.js', UNFORMATTED);
    write('projects/private/notes.ts', UNFORMATTED);
    write('packages/protocol/src/new.ts', UNFORMATTED);
    write(NODE_FILE, UNFORMATTED);

    const failed = script(workspace, 'format:check');
    assert.equal(failed.status, 1, failed.stderr);
    assert.deepEqual(failed.stderr.match(/\S+\.(ts|js)\b/g).sort(), [
      'packages/protocol/src/new.ts',
      NODE_FILE,
    ]);

    assert.equal(script(workspace, 'format').status, 0);
    assert.equal(readFileSync(path.join(root, NODE_FILE), 'utf8'), FORMATTED);
    const passed = script(workspace, 'format:check');
    assert.equal(passed.status, 0, passed.stderr);
  });

test('format leaves files behind a symlinked directory alone', (t) => {
  const { root, script } = checkout(t);
  const outside = mkdtempSync(path.join(os.tmpdir(), 'format-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(path.join(outside, 'changed.ts'), UNFORMATTED);
  rmSync(path.join(root, 'services/node/src'), { recursive: true });
  symlinkSync(outside, path.join(root, 'services/node/src'));
  assert.equal(script('.', 'format').status, 0);
  assert.equal(readFileSync(path.join(outside, 'changed.ts'), 'utf8'), UNFORMATTED);
});

test('format skips files outside the checkout', (t) => {
  const { root, script } = checkout(t);
  const outside = mkdtempSync(path.join(os.tmpdir(), 'format-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const file = path.join(outside, 'changed.ts');
  writeFileSync(file, UNFORMATTED);
  assert.equal(formatCheckCommand([file], root), null);
  assert.deepEqual(formatCheckCommand([file, NODE_FILE], root).slice(3), [
    path.join(root, NODE_FILE),
  ]);
  const written = script('.', 'format', '', [file]);
  assert.equal(written.status, 0, written.stderr);
  assert.equal(readFileSync(file, 'utf8'), UNFORMATTED);
});

test('prepush:quality stops at an unformatted committed file in any workspace', (t) => {
  const { git, write, script } = checkout(t);
  write(NODE_FILE, UNFORMATTED);
  git('commit', '-qam', 'change');
  // Fixed in the working tree only: the pushed commit still holds the unformatted file.
  write(NODE_FILE, FORMATTED);
  const failed = script('.', 'prepush:quality');
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stderr, /services\/node\/src\/changed\.ts/);
  assert.doesNotMatch(failed.stdout, /workspace structure/);

  write(NODE_FILE, `${FORMATTED}export const other = 1;\n`);
  git('commit', '-qam', 'format');
  const passed = script('.', 'prepush:quality');
  // The next gate is reached; the fixture is not a full checkout, so that one may fail.
  assert.match(passed.stdout, /1 file\(s\) passed prettier --check/);
  assert.match(passed.stdout, /workspace structure/);
});

test('prepush:quality checks files an earlier push of the branch changed, with their configuration', (t) => {
  const { git, write, script } = checkout(t);
  write('packages/quoted/package.json', '{ "name": "quoted", "prettier": { "semi": false } }\n');
  git('add', '-A');
  git('commit', '-qm', 'configure');
  git('branch', '-f', 'main');
  write('packages/quoted/index.ts', 'export const value = 1\n');
  write(NODE_FILE, UNFORMATTED);
  git('add', '-A');
  git('commit', '-qm', 'first push');
  const pushed = git('rev-parse', 'HEAD');
  write('docs/note.md', 'Note\n');
  git('add', '-A');
  git('commit', '-qm', 'second push');
  const line = `refs/heads/change ${git('rev-parse', 'HEAD')} refs/heads/change ${pushed}\n`;
  const failed = script('.', 'prepush:quality', line);
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stderr, /services\/node\/src\/changed\.ts/);
  assert.doesNotMatch(failed.stderr, /packages\/quoted/);

  const second = git('rev-parse', 'HEAD');
  git('commit', '-q', '--allow-empty', '-m', 'empty push');
  const emptyLine = `refs/heads/change ${git('rev-parse', 'HEAD')} refs/heads/change ${second}\n`;
  const empty = script('.', 'prepush:quality', emptyLine);
  assert.equal(empty.status, 1, empty.stdout + empty.stderr);
  assert.match(empty.stderr, /services\/node\/src\/changed\.ts/);
});
