// Staged work across a blind trial's restore. Real Git, isolated by the real blind-git.py.
// Run from services/gateway: TSX_TSCONFIG_PATH=tsconfig.json node --import tsx --test src/evals/blind-git-restore.live.ts
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { type BlindGitSpec, buildBlindGitCommand } from './blind-git.js';

const root = mkdtempSync(path.join(tmpdir(), 'blind-git-restore-'));
after(() => rmSync(root, { recursive: true, force: true }));
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const script = fileURLToPath(new URL('./blind-git.py', import.meta.url));

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim();
}
function commit(repo: string, message: string): string {
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-qm', message);
  return git(repo, 'rev-parse', 'HEAD');
}
function run(action: 'isolate' | 'restore', spec: BlindGitSpec): void {
  execFileSync('bash', ['-c', buildBlindGitCommand(action, spec)], { env, stdio: 'pipe' });
}
const packs = (directory: string) =>
  readdirSync(path.join(directory, 'objects/pack')).filter((name) => name.endsWith('.pack'));

const BULK_COUNT = 9_000;

function fixture(
  label: string,
  withModule: boolean,
  moduleAhead:
    | false
    | 'other-file'
    | 'same-file'
    | 'directory'
    | 'deleted-directory'
    | 'bulk' = false,
) {
  const dir = path.join(root, label);
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(repo, 'value.txt'), 'base\n');
  writeFileSync(path.join(repo, 'other.txt'), 'other\n');
  if (withModule) {
    const upstream = path.join(dir, 'module');
    mkdirSync(upstream);
    git(upstream, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(upstream, 'value.txt'), 'module\n');
    if (moduleAhead === 'deleted-directory') {
      mkdirSync(path.join(upstream, 'config'));
      writeFileSync(path.join(upstream, 'config/defaults.json'), '{}\n');
    }
    commit(upstream, 'module');
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', upstream, 'sdk');
  }
  const baseSha = commit(repo, 'base');
  let moduleHead: string | undefined;
  if (moduleAhead) {
    // A reference-only file past the trial's base: the original module keeps this HEAD.
    writeFileSync(path.join(repo, 'sdk/answer.txt'), 'reference-only\n');
    if (moduleAhead === 'same-file')
      writeFileSync(path.join(repo, 'sdk/value.txt'), 'module\nreference line\n');
    if (moduleAhead === 'directory') {
      mkdirSync(path.join(repo, 'sdk/config'));
      writeFileSync(path.join(repo, 'sdk/config/defaults.json'), '{}\n');
    }
    if (moduleAhead === 'bulk') {
      // A generated update on the original side, disjoint from the worker's staged one.
      mkdirSync(path.join(repo, 'sdk/reference-generated'));
      for (let index = 0; index < BULK_COUNT; index++)
        writeFileSync(path.join(repo, `sdk/reference-generated/file-${index}.txt`), `${index}\n`);
    }
    if (moduleAhead === 'deleted-directory')
      rmSync(path.join(repo, 'sdk/config'), { recursive: true });
    moduleHead = commit(path.join(repo, 'sdk'), 'hidden module answer');
    commit(repo, 'hidden answer');
  }
  const spec: BlindGitSpec = {
    slotId: 'restore-fixture',
    slotEpoch: 1,
    repo,
    capsule: path.join(dir, '.farmslot-blind-evals/restore-fixture/trial-1'),
    runId: 'trial',
    branch: 'eval/trial',
    baseSha,
    referenceCommits: [],
  };
  run('isolate', spec);
  return { repo, spec, moduleHead };
}

/** Stage `staged`, then edit the file again: the staged blob exists only in the trial's store. */
function stageThenEdit(worktree: string): string {
  writeFileSync(path.join(worktree, 'value.txt'), 'staged\n');
  git(worktree, 'add', 'value.txt');
  writeFileSync(path.join(worktree, 'value.txt'), 'edited after staging\n');
  return git(worktree, 'rev-parse', ':value.txt');
}

test('a staged blob inside an initialized submodule survives restore', () => {
  const { repo, spec } = fixture('module', true);
  const module = path.join(repo, 'sdk');
  const staged = stageThenEdit(module);
  run('restore', spec);
  // The superproject index is clean: every blob it names was already in the original store.
  assert.deepEqual(packs(path.join(repo, '.git')), [], 'no staged-object pack');
  assert.equal(git(module, 'rev-parse', ':value.txt'), staged, 'the module index still stages it');
  assert.equal(git(module, 'cat-file', 'blob', staged), 'staged');
  assert.equal(readFileSync(path.join(module, 'value.txt'), 'utf8'), 'edited after staging\n');
});

test('a submodule whose original head differs from the trial base receives only the staged delta', () => {
  const { repo, spec, moduleHead } = fixture('ahead', true, 'other-file');
  const module = path.join(repo, 'sdk');
  writeFileSync(path.join(module, 'value.txt'), 'staged\n');
  git(module, 'add', 'value.txt');
  writeFileSync(path.join(module, 'added.txt'), 'added\n');
  git(module, 'add', 'added.txt');
  run('restore', spec);
  assert.equal(git(module, 'rev-parse', 'HEAD'), moduleHead, 'the original module head stays');
  assert.equal(
    git(module, 'diff', '--cached', '--name-status'),
    'A\tadded.txt\nM\tvalue.txt',
    'answer.txt is not staged for deletion',
  );
  assert.equal(git(module, 'show', ':value.txt'), 'staged');
});

test('a staged path the original head also changed holds the restore with the candidate intact', () => {
  const { repo, spec } = fixture('ahead-same', true, 'same-file');
  const module = path.join(repo, 'sdk');
  // The worker edits a different line of a file the hidden commit also changed.
  writeFileSync(path.join(module, 'value.txt'), 'module edited by worker\n');
  git(module, 'add', 'value.txt');
  // A whole-blob install would stage a reversal of "reference line" the worker never made.
  assert.throws(() => run('restore', spec), /original commit of .* also changes staged paths/);
  assert.equal(
    git(repo, 'config', 'farmslot.blindRun'),
    'trial',
    'the trial marker stays for a retry',
  );
  assert.equal(
    git(module, 'show', ':value.txt'),
    'module edited by worker',
    'the staged work is intact',
  );
});

test('a staged file where the original head added a directory holds the restore', () => {
  const { repo, spec, moduleHead } = fixture('ahead-directory', true, 'directory');
  const module = path.join(repo, 'sdk');
  // The worker stages a file named like the directory the hidden commit adds.
  writeFileSync(path.join(module, 'config'), 'worker file\n');
  git(module, 'add', 'config');
  // Replacing the directory with this file would stage deletion of config/defaults.json.
  assert.throws(() => run('restore', spec), /original commit of .* also changes staged paths/);
  assert.equal(git(repo, 'config', 'farmslot.blindRun'), 'trial', 'the trial marker stays');
  // The retained original store; its core.worktree is relative to where it used to live.
  const original = [`--git-dir=${path.join(spec.capsule, 'original.entry/modules/sdk')}`];
  original.push(`--work-tree=${module}`);
  assert.equal(git(module, ...original, 'rev-parse', 'HEAD'), moduleHead);
  assert.match(
    git(module, ...original, 'ls-files', '--stage', 'config/defaults.json'),
    /\tconfig\/defaults\.json$/,
    'the original module index still holds the added file',
  );
});

test('a staged file where the original head deleted the directory restores', () => {
  const { repo, spec, moduleHead } = fixture('deleted-directory', true, 'deleted-directory');
  const module = path.join(repo, 'sdk');
  // The worker commits a file in place of config/, then stages an edit to it. The original
  // head removed config/defaults.json, so installing the file evicts no original entry.
  rmSync(path.join(module, 'config'), { recursive: true });
  writeFileSync(path.join(module, 'config'), 'worker file\n');
  commit(module, 'worker replaces config');
  writeFileSync(path.join(module, 'config'), 'worker file\nstaged edit\n');
  git(module, 'add', 'config');
  run('restore', spec);
  assert.equal(git(module, 'rev-parse', 'HEAD'), moduleHead, 'the original module head stays');
  assert.equal(git(module, 'show', ':config'), 'worker file\nstaged edit');
});

test('a worker commit in a submodule followed by a staged edit of the same file restores', () => {
  const { repo, spec } = fixture('worker-commit', true);
  const module = path.join(repo, 'sdk');
  const base = git(module, 'rev-parse', 'HEAD');
  writeFileSync(path.join(module, 'value.txt'), 'module\nworker commit\n');
  commit(module, 'worker commit');
  writeFileSync(path.join(module, 'value.txt'), 'module\nworker commit\nstaged follow-up\n');
  git(module, 'add', 'value.txt');
  // Only the worker moved value.txt; the original module still sits at the trial base.
  run('restore', spec);
  assert.equal(spawnSync('git', ['-C', repo, 'config', 'farmslot.blindRun'], { env }).status, 1);
  assert.equal(git(module, 'rev-parse', 'HEAD'), base, 'the original module head stays');
  assert.equal(git(module, 'show', ':value.txt'), 'module\nworker commit\nstaged follow-up');
});

test('a bulk staged change in a submodule ahead of the trial base restores', () => {
  // Both sides carry thousands of disjoint paths: the overlap check must stay linear.
  const { repo, spec } = fixture('bulk', true, 'bulk');
  const module = path.join(repo, 'sdk');
  // More path bytes than any argument list holds (Linux 2 MiB, macOS 1 MiB).
  const directory = path.join(module, `generated-${'a'.repeat(240)}`);
  mkdirSync(directory);
  const count = BULK_COUNT;
  for (let index = 0; index < count; index++)
    writeFileSync(path.join(directory, `file-${index}.txt`), `${index}\n`);
  git(module, 'add', '.');
  const started = performance.now();
  run('restore', spec);
  console.log(`bulk restore: ${Math.round(performance.now() - started)} ms`);
  assert.equal(spawnSync('git', ['-C', repo, 'config', 'farmslot.blindRun'], { env }).status, 1);
  assert.match(
    git(module, 'diff', '--cached', '--shortstat'),
    new RegExp(`^${count} files changed`),
    'every staged path carried over',
  );
});

test('a restore interrupted right after the Git swap has already returned the staged index', () => {
  const { repo, spec } = fixture('swap', false);
  const staged = stageThenEdit(repo);
  // Stop the moment the original Git returns: the marker left with the trial's Git.
  const interrupted = spawnSync(
    'python3',
    [
      '-c',
      `
import json, runpy, sys
from pathlib import Path
module = runpy.run_path(sys.argv[1], run_name='fixture')
rename = Path.rename
def interrupt(source, target):
    result = rename(source, target)
    if source.name == 'original.entry':
        raise RuntimeError('fixture interrupted restore')
    return result
Path.rename = interrupt
module['restore'](json.loads(sys.argv[2]))
`,
      script,
      JSON.stringify(spec),
    ],
    { env, encoding: 'utf8' },
  );
  assert.match(interrupted.stderr, /fixture interrupted restore/);
  assert.equal(spawnSync('git', ['-C', repo, 'config', 'farmslot.blindRun'], { env }).status, 1);
  assert.equal(git(repo, 'branch', '--show-current'), 'eval/trial');
  assert.equal(git(repo, 'rev-parse', ':value.txt'), staged, 'the index returned before the swap');
  assert.equal(git(repo, 'cat-file', 'blob', staged), 'staged');
  const [pack] = packs(path.join(repo, '.git'));
  const objects = git(repo, 'verify-pack', '-v', path.join(repo, '.git/objects/pack', pack!))
    .split('\n')
    .filter((line) => /^[0-9a-f]{40} /.test(line));
  assert.deepEqual(
    objects.map((line) => line.split(' ')[0]),
    [staged],
    'only the blob missing from the original travels',
  );
});
