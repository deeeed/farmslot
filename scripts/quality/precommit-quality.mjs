#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
import { constants as osConstants } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const commandCenterRequire = createRequire(join(repoRoot, 'apps/command-center/package.json'));
const eslintPackagePath = commandCenterRequire.resolve('eslint/package.json');
const eslintBin = join(dirname(eslintPackagePath), 'bin/eslint.js');
const prettierBin = commandCenterRequire.resolve('prettier/bin/prettier.cjs');

function exitCodeFor(result) {
  if (result.status !== null) return result.status;
  if (result.signal) return 128 + (osConstants.signals[result.signal] ?? 0);
  return 1;
}

class CommandFailedError extends Error {
  constructor(command, args, result) {
    super(`${command} ${args.join(' ')} failed with exit code ${exitCodeFor(result)}`);
    this.exitCode = exitCodeFor(result);
  }
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: repoRoot, stdio: 'inherit', shell: false });
  const status = exitCodeFor(result);
  if (status !== 0 && !(options.allowLintIssues && status === 1)) {
    throw new CommandFailedError(command, args, result);
  }
}

function capture(command, args) {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) {
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    throw new CommandFailedError(command, args, result);
  }
  return result.stdout;
}

function hasTrackedUnstagedChanges() {
  const tracked = spawnSync('git', ['diff', '--quiet', '--ignore-submodules', '--'], {
    cwd: repoRoot,
    shell: false,
  });
  if (tracked.status === 1) return true;
  if (tracked.status !== 0) throw new CommandFailedError('git', ['diff', '--quiet'], tracked);
  return false;
}

function currentStashRef() {
  const result = spawnSync('git', ['rev-parse', '-q', '--verify', 'refs/stash'], {
    cwd: repoRoot,
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return exitCodeFor(result) === 0 ? result.stdout.trim() : null;
}

/** Stash tracked unstaged edits only — not --include-untracked (stashing node_modules breaks ESLint). */
function stashTrackedUnstagedKeepingIndex() {
  const before = currentStashRef();
  const args = [
    'stash',
    'push',
    '--quiet',
    '--keep-index',
    '-m',
    `farmslot-precommit-quality-${process.pid}`,
  ];
  const result = spawnSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const status = exitCodeFor(result);
  // `git stash push --quiet` exits 0 even when there is nothing to save. Only a
  // new refs/stash entry proves this hook stashed something; otherwise the later
  // `git stash pop` would pop whatever entry the operator had parked on top.
  if (status === 0) return currentStashRef() !== before;
  const msg = `${result.stderr ?? ''}${result.stdout ?? ''}`;
  if (status === 1 && /No local changes to save/i.test(msg)) return false;
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  throw new CommandFailedError('git', args, result);
}

function splitNullList(output) {
  return output.split('\0').filter(Boolean);
}

function chunks(values, size) {
  const result = [];
  for (let index = 0; index < values.length; index += size) {
    result.push(values.slice(index, index + size));
  }
  return result;
}

const FULL_ESLINT_INPUT_FILES = new Set([
  'eslint.config.mjs',
  'apps/command-center/eslint.config.mjs',
  'scripts/quality/eslint-baseline.json',
  'scripts/quality/check-eslint-ratchet.mjs',
  'scripts/quality/eslint-cache.mjs',
]);

function requiresFullEslintRatchet(staged, deleted) {
  return (
    staged.some((file) => FULL_ESLINT_INPUT_FILES.has(file)) ||
    deleted.some((file) => /\.[cm]?[jt]sx?$/.test(file))
  );
}

const stagedFiles = splitNullList(
  capture('git', ['diff', '--name-only', '--cached', '--diff-filter=ACMRD', '-z']),
);
const existingStagedFiles = stagedFiles.filter((file) => existsSync(join(repoRoot, file)));
// Prettier exits 2 when a path argument is a symlink, even if .prettierignore lists it.
const prettierFiles = existingStagedFiles.filter(
  (file) => !lstatSync(join(repoRoot, file)).isSymbolicLink(),
);
const deletedStagedFiles = stagedFiles.filter((file) => !existsSync(join(repoRoot, file)));
const eslintFiles = existingStagedFiles.filter((file) => /\.[cm]?[jt]sx?$/.test(file));

let stashedUnstagedChanges = false;
let stashRestoreFailed = false;

try {
  if (stagedFiles.length === 0) {
    console.log('farmslot pre-commit: no staged files; skipping quality hook.');
    process.exit(0);
  }

  if (hasTrackedUnstagedChanges()) {
    stashedUnstagedChanges = stashTrackedUnstagedKeepingIndex();
  }

  for (const batch of chunks(eslintFiles, 100)) {
    run(process.execPath, [eslintBin, '--fix', ...batch], { allowLintIssues: true });
  }
  for (const batch of chunks(prettierFiles, 100)) {
    run(process.execPath, [prettierBin, '--write', '--ignore-unknown', ...batch]);
  }
  for (const batch of chunks(existingStagedFiles, 100)) {
    run('git', ['add', '--', ...batch]);
  }
  for (const batch of chunks(deletedStagedFiles, 100)) {
    // Keep staged deletions staged after format/lint rewrites. `git add --`
    // rejects an absent pathspec, so deleted files need the removal path.
    run('git', ['rm', '--cached', '--ignore-unmatch', '--', ...batch]);
  }

  run('node', ['scripts/quality/check-no-first-party-legacy.mjs']);
  if (requiresFullEslintRatchet(stagedFiles, deletedStagedFiles)) {
    run('node', ['scripts/quality/check-eslint-ratchet.mjs', '--strict-stale']);
  } else {
    for (const batch of chunks(eslintFiles, 200)) {
      run('node', [
        'scripts/quality/check-eslint-ratchet.mjs',
        '--strict-stale',
        '--files',
        ...batch,
      ]);
    }
  }
  if (existsSync(join(repoRoot, 'apps/command-center/scripts/check-type-escape-ratchet.mjs'))) {
    run('node', ['apps/command-center/scripts/check-type-escape-ratchet.mjs', '--strict-stale']);
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = error?.exitCode ?? 1;
} finally {
  if (stashedUnstagedChanges) {
    const result = spawnSync('git', ['stash', 'pop'], {
      cwd: repoRoot,
      encoding: 'utf8',
      shell: false,
      stdio: ['inherit', 'inherit', 'pipe'],
    });
    if (result.status !== 0) {
      stashRestoreFailed = true;
      process.stderr.write(
        'pre-commit: could not restore unstaged edits from stash (entry kept). ' +
          'After commit, run: git stash list && git stash pop\n',
      );
      if (result.stderr) process.stderr.write(result.stderr);
    }
  }
}

if (process.exitCode) {
  process.exit(process.exitCode);
}
if (stashRestoreFailed) {
  process.stderr.write(
    'pre-commit: quality checks passed; commit may proceed. Resolve stash after commit.\n',
  );
}
console.log('farmslot pre-commit: repo ESLint ratchet, Prettier, and type ratchets passed.');
