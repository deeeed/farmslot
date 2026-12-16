import assert from 'node:assert/strict';
import { execFile as execFileCallback, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { runWorkspaceObservedRead } from '../resources/workspace-read.js';
import { makeVars } from '../runners/test-fixtures.js';

import { gitBranchDiff, gitDiff, gitExec, gitStatus } from './git.js';
import { farmGitArgv } from './git-repository.js';

const execFile = promisify(execFileCallback);

test('an observed Git status cannot refresh the watched index while reading unchanged bytes', async () => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'observed-git-status-'));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
  const git = (...args: string[]) => execFile('git', args, { cwd: repo, env });
  try {
    await git('init', '-b', 'main');
    const file = path.join(repo, 'tracked.txt');
    await writeFile(file, 'unchanged bytes\n');
    await git('add', 'tracked.txt');
    await git(
      '-c',
      'commit.gpgsign=false',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@invalid',
      'commit',
      '-m',
      'test: seed observed Git fixture',
    );
    const before = await readFile(path.join(repo, '.git/index'));
    const clock = (await stat(file)).mtimeMs / 1000 + 5;
    await utimes(file, clock, clock);
    const result = await runWorkspaceObservedRead(() =>
      gitStatus(
        { slotId: 'owned' },
        {
          resolveRepo: async () => repo,
          loadVars: async () => makeVars({ repo, remoteRepo: repo }),
          runOnSlot: async (_vars, argv, options) => {
            try {
              const output = await execFile(argv[0], argv.slice(1), { cwd: options?.cwd, env });
              return { ...output, exitCode: 0 };
            } catch (error) {
              const failure = error as Error & { code: number; stdout: string; stderr: string };
              if (typeof failure.code !== 'number') throw error;
              return { stdout: failure.stdout, stderr: failure.stderr, exitCode: failure.code };
            }
          },
        },
      ),
    );
    assert.deepEqual(result.changes, []);
    assert.deepEqual(await readFile(path.join(repo, '.git/index')), before);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test('direct Git status, diff, and branchDiff do not refresh .git/index while reading unchanged bytes', async (t) => {
  const repo = await mkdtemp(path.join(os.tmpdir(), 'direct-git-readonly-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
  const git = (...args: string[]) => execFile('git', args, { cwd: repo, env });
  const runOnSlot = async (
    _vars: unknown,
    argv: string[],
    options?: { cwd?: string; env?: Record<string, string> },
  ) => {
    const wrapped = farmGitArgv(argv, options?.env);
    try {
      const output = await execFile(wrapped[0], wrapped.slice(1), { cwd: options?.cwd, env });
      return { ...output, exitCode: 0 };
    } catch (error) {
      const failure = error as Error & { code: number; stdout: string; stderr: string };
      if (typeof failure.code !== 'number') throw error;
      return { stdout: failure.stdout, stderr: failure.stderr, exitCode: failure.code };
    }
  };
  const deps = {
    resolveRepo: async () => repo,
    loadVars: async () => makeVars({ repo, remoteRepo: repo }),
    runOnSlot,
  };
  await git('init', '-b', 'main');
  const file = path.join(repo, 'tracked.txt');
  await writeFile(file, 'unchanged bytes\n');
  await git('add', 'tracked.txt');
  await git(
    '-c',
    'commit.gpgsign=false',
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@invalid',
    'commit',
    '-m',
    'test: seed direct readonly Git fixture',
  );
  await writeFile(path.join(repo, 'untracked.txt'), 'untracked content\n');
  const before = await readFile(path.join(repo, '.git/index'));
  const clock = (await stat(file)).mtimeMs / 1000 + 5;
  await utimes(file, clock, clock);
  const status = await gitStatus({ slotId: 'owned' }, deps);
  const diff = await gitDiff({ slotId: 'owned', target: 'worktree', includeUntracked: true }, deps);
  const branchDiff = await gitBranchDiff(
    { slotId: 'owned', base: 'main', target: 'worktree' },
    deps,
  );
  assert.deepEqual(status.changes, [{ path: 'untracked.txt', status: '?', staged: false }]);
  assert.match(diff.diff, /untracked\.txt/u);
  assert.deepEqual(
    branchDiff.files.map((entry) => entry.path),
    ['untracked.txt'],
  );
  assert.deepEqual(await readFile(path.join(repo, '.git/index')), before);

  // Also verify working-tree diff succeeds cleanly while .git/index.lock is held.
  const indexLock = path.join(repo, '.git/index.lock');
  const holder = spawn('git', ['-C', repo, 'update-index', '--index-info'], { env });
  const closed = new Promise<void>((resolve) => holder.once('close', () => resolve()));
  t.after(async () => {
    if (!holder.stdin.writableEnded) holder.stdin.end();
    await closed;
  });
  while (!existsSync(indexLock)) {
    assert.equal(holder.exitCode, null);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const contended = await gitDiff(
    { slotId: 'owned', target: 'worktree', includeUntracked: true },
    deps,
  );
  assert.match(contended.diff, /untracked\.txt/u);
  holder.stdin.end();
  await closed;
  assert.deepEqual(await readFile(path.join(repo, '.git/index')), before);
});

test('farmGitArgv isolates working-tree diff reads and leaves range, cached, and status unedited', () => {
  assert.equal(
    farmGitArgv(['git', '--no-optional-locks', 'diff', '--full-index'])[2]?.includes(
      'GIT_INDEX_FILE',
    ),
    true,
  );
  assert.equal(
    farmGitArgv(['git', '--no-optional-locks', 'diff', '--name-status', 'abc123'])[2]?.includes(
      'GIT_INDEX_FILE',
    ),
    true,
  );
  assert.equal(
    farmGitArgv(['git', '--no-optional-locks', 'diff', '--', 'a..b.md'])[2]?.includes(
      'GIT_INDEX_FILE',
    ),
    true,
  );
  assert.notEqual(
    farmGitArgv(['git', '--no-optional-locks', 'diff', 'main..HEAD'])[2]?.includes(
      'GIT_INDEX_FILE',
    ),
    true,
  );
  assert.notEqual(
    farmGitArgv(['git', '--no-optional-locks', 'diff', '--cached'])[2]?.includes('GIT_INDEX_FILE'),
    true,
  );
  assert.notEqual(
    farmGitArgv(['git', '--no-optional-locks', 'status', '--porcelain=v1'])[2]?.includes(
      'GIT_INDEX_FILE',
    ),
    true,
  );
});

test('mutating gitExec commands omit --no-optional-locks while status and diff include it', async () => {
  const seen: string[][] = [];
  const deps = {
    resolveRepo: async () => '/repo',
    loadVars: async () => makeVars({ repo: '/repo', remoteRepo: '/repo' }),
    runOnSlot: async (_vars: unknown, argv: string[]) => {
      seen.push(argv);
      return { stdout: '', stderr: '', exitCode: 0 };
    },
  };
  for (const args of [
    ['add', '--', 'a.txt'],
    ['reset', 'HEAD', '--', 'a.txt'],
    ['checkout', '--', 'a.txt'],
    ['fetch', '--no-tags', 'origin', 'main'],
  ]) {
    await gitExec('owned', args, undefined, deps);
  }
  assert.equal(seen.length, 4);
  for (const argv of seen) {
    assert.equal(argv.includes('--no-optional-locks'), false, argv.join(' '));
  }
  seen.length = 0;
  await gitExec('owned', ['status', '--porcelain=v1'], undefined, deps);
  await gitExec('owned', ['diff'], undefined, deps);
  assert.equal(seen.length, 2);
  for (const argv of seen) {
    assert.equal(argv.includes('--no-optional-locks'), true, argv.join(' '));
  }
});
