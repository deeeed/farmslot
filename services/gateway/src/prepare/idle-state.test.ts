import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  alreadyIdle,
  IDLE_STATE_MARKER,
  idleStateCommand,
  parseIdleState,
  type SlotIdleState,
} from './idle-state.js';

function git(cwd: string, ...args: string[]) {
  const result = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

/** A clean primary clone on main at origin/main, with origin/HEAD set. */
function idleClone(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(path.join(tmpdir(), 'idle-state-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'slot');
  const origin = path.join(root, 'origin.git');
  mkdirSync(repo);
  git(root, 'init', '-q', '--bare', origin);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  writeFileSync(path.join(repo, 'README.md'), 'base\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  return repo;
}

function inspect(repo: string): SlotIdleState {
  const result = spawnSync('/bin/sh', ['-c', idleStateCommand('main')], {
    cwd: repo,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const state = parseIdleState(result.stdout);
  assert.ok(state);
  return state;
}

test('a clean clone on origin/main reads as idle', (t) => {
  const repo = idleClone(t);
  const state = inspect(repo);
  assert.deepEqual(state, {
    linked: false,
    branch: 'main',
    head: git(repo, 'rev-parse', 'HEAD'),
    base: git(repo, 'rev-parse', 'origin/main'),
    originHead: 'refs/remotes/origin/main',
    dirty: false,
  });
  assert.equal(alreadyIdle(state, 'main', 'main'), true);
  assert.equal(
    alreadyIdle(state, 'wt/slot-1', 'main'),
    false,
    'a linked slot targets its own branch',
  );
});

const NOT_IDLE: Array<[string, (repo: string) => void]> = [
  ['an untracked file', (repo) => writeFileSync(path.join(repo, 'scratch.txt'), 'x\n')],
  [
    'an untracked directory that status.showUntrackedFiles=no hides',
    (repo) => {
      git(repo, 'config', 'status.showUntrackedFiles', 'no');
      mkdirSync(path.join(repo, 'scratch'));
      writeFileSync(path.join(repo, 'scratch', 'file.txt'), 'x\n');
    },
  ],
  [
    'an unreadable index',
    (repo) =>
      writeFileSync(path.join(repo, git(repo, 'rev-parse', '--git-path', 'index')), 'garbage'),
  ],
  ['an edited tracked file', (repo) => writeFileSync(path.join(repo, 'README.md'), 'edited\n')],
  [
    'an assume-unchanged entry',
    (repo) => {
      git(repo, 'update-index', '--assume-unchanged', 'README.md');
      writeFileSync(path.join(repo, 'README.md'), 'hidden\n');
    },
  ],
  ['a skip-worktree entry', (repo) => git(repo, 'update-index', '--skip-worktree', 'README.md')],
  [
    'an old index lock',
    (repo) => {
      const lock = path.join(repo, git(repo, 'rev-parse', '--git-path', 'index.lock'));
      writeFileSync(lock, '');
      const old = new Date(Date.now() - 60_000);
      utimesSync(lock, old, old);
    },
  ],
  [
    'a merge in progress',
    (repo) =>
      writeFileSync(
        path.join(repo, git(repo, 'rev-parse', '--git-path', 'MERGE_HEAD')),
        `${git(repo, 'rev-parse', 'HEAD')}\n`,
      ),
  ],
  [
    'a rebase in progress',
    (repo) => mkdirSync(path.join(repo, git(repo, 'rev-parse', '--git-path', 'rebase-merge'))),
  ],
  ['a detached HEAD', (repo) => git(repo, 'checkout', '-q', '--detach')],
  ['a local commit', (repo) => git(repo, 'commit', '-q', '--allow-empty', '-m', 'local')],
  ['no origin/HEAD', (repo) => git(repo, 'remote', 'set-head', 'origin', '-d')],
  ['no origin/main', (repo) => git(repo, 'update-ref', '-d', 'refs/remotes/origin/main')],
];

for (const [name, change] of NOT_IDLE) {
  test(`a clone on main with ${name} is not idle`, (t) => {
    const repo = idleClone(t);
    change(repo);
    assert.equal(alreadyIdle(inspect(repo), 'main', 'main'), false);
  });
}

test('the idle probe skips the index listing on a dirty checkout', (t) => {
  const repo = idleClone(t);
  writeFileSync(path.join(repo, 'README.md'), 'edited\n');
  const result = spawnSync('/bin/sh', ['-c', idleStateCommand('main')], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, GIT_TRACE: '1' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseIdleState(result.stdout)?.dirty, true);
  assert.doesNotMatch(result.stderr, /built-in: git ls-files/);
});

test('a linked worktree reports linked', (t) => {
  const repo = idleClone(t);
  const worktree = `${repo}-wt`;
  git(repo, 'worktree', 'add', '-q', '-b', 'wt/slot-1', worktree, 'origin/main');
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const state = inspect(worktree);
  assert.equal(state.linked, true);
  assert.equal(alreadyIdle(state, 'wt/slot-1', 'main'), true);
});

test('only the report after the last marker is read', () => {
  assert.equal(parseIdleState('From origin\nbranch=feat\n'), null, 'a fetch that stopped early');
  const state = parseIdleState(
    `branch=noise\n${IDLE_STATE_MARKER}\nlinked=0\nbranch=main\nhead=a\nbase=a\noriginHead=refs/remotes/origin/main\ndirty=0\n`,
  );
  assert.equal(state?.branch, 'main');
  assert.equal(
    parseIdleState(`${IDLE_STATE_MARKER}\nbranch=main\n`)?.dirty,
    true,
    'unread reads dirty',
  );
});
