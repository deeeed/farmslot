// Worktree prune guards over a real git repository, real `git worktree list --porcelain`
// output and a real process working inside one worktree (read back through lsof).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { liveProcessCwds, nestedGitCheckout } from '../host-services/worktree-ops.js';

import { fleetWorktreesPrune } from './worktree-prune.js';
import {
  parseWorktreePorcelain,
  prBranchGuards,
  worktreeKeepReason,
  type WorktreePruneGuards,
} from './worktree-prune-plan.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

function repoWithWorktrees() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'wt-prune-')));
  const primary = path.join(root, 'primary');
  execFileSync('git', ['init', '-q', '-b', 'main', primary]);
  git(
    primary,
    '-c',
    'user.email=t@t',
    '-c',
    'user.name=t',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'init',
  );
  writeFileSync(path.join(primary, 'tracked.txt'), 'base\n');
  git(primary, 'add', 'tracked.txt');
  git(primary, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'file');
  const names = ['merged', 'closed', 'open', 'dirty', 'locked', 'busy', 'slot', 'no-pr'];
  for (const name of names)
    git(primary, 'worktree', 'add', '-q', '-b', name, path.join(root, name));
  git(primary, 'worktree', 'add', '-q', '--detach', path.join(root, 'detached'));
  git(primary, 'worktree', 'lock', path.join(root, 'locked'));
  writeFileSync(path.join(root, 'dirty', 'tracked.txt'), 'changed\n');
  return { root, primary };
}

test('every guard keeps its worktree and only merged or closed clean ones are removable', async (t) => {
  const { root, primary } = repoWithWorktrees();
  const busy = spawn('sleep', ['30'], { cwd: path.join(root, 'busy'), stdio: 'ignore' });
  t.after(() => {
    busy.kill();
    rmSync(root, { recursive: true, force: true });
  });
  const entries = parseWorktreePorcelain(git(primary, 'worktree', 'list', '--porcelain'));
  const finished = (number: number, state: 'MERGED' | 'CLOSED') => ({ number, state });
  const guards: WorktreePruneGuards = {
    openPrBranches: new Set(['open']),
    finishedPrs: new Map([
      ['merged', finished(1, 'MERGED')],
      ['closed', finished(2, 'CLOSED')],
      ['open', finished(3, 'MERGED')],
      ['dirty', finished(4, 'MERGED')],
      ['locked', finished(5, 'MERGED')],
      ['busy', finished(6, 'MERGED')],
      ['slot', finished(7, 'MERGED')],
    ]),
    activeCwds: await liveProcessCwds(),
    slotPaths: [path.join(root, 'slot')],
  };
  const reasons = Object.fromEntries(
    entries.map((entry, index) => [
      path.basename(entry.path),
      worktreeKeepReason(entry, index, guards),
    ]),
  );
  assert.deepEqual(reasons, {
    primary: 'primary checkout',
    merged: null,
    closed: null,
    open: 'open pull request',
    // Tracked changes are caught after these guards, by git status on the survivors.
    dirty: null,
    locked: 'locked',
    busy: 'a live process works inside it',
    slot: 'farm slot checkout',
    'no-pr': 'no merged or closed pull request among the newest listed',
    detached: 'detached HEAD',
  });
  assert.notEqual(git(path.join(root, 'dirty'), 'status', '--porcelain').trim(), '');
});

test('prune refuses everything when pull requests cannot be read', async (t) => {
  const { root, primary } = repoWithWorktrees();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // No GitHub remote: gh cannot resolve the repository, so the open-PR guard is unknown.
  await assert.rejects(
    fleetWorktreesPrune({ repo: path.join(root, 'merged'), apply: true }),
    (error: Error & { code?: string }) =>
      error.code === 'UNAVAILABLE' &&
      /Refusing to prune: cannot read pull requests/.test(error.message),
  );
  for (const name of ['merged', 'closed', 'dirty', 'busy'])
    assert.ok(existsSync(path.join(root, name)), `${name} must still exist`);
  assert.equal(parseWorktreePorcelain(git(primary, 'worktree', 'list', '--porcelain')).length, 10);
});

test('prune rejects malformed params', async () => {
  await assert.rejects(
    // @ts-expect-error apply must be a boolean; the gateway rejects a string at runtime too.
    fleetWorktreesPrune({ apply: 'yes' }),
    /takes \{ repo\?: string, apply\?: boolean \}/,
  );
});

test('a fork pull request never marks a same-named local branch removable', () => {
  const guards = prBranchGuards([
    { number: 9, headRefName: 'fix/foo', state: 'CLOSED', isCrossRepository: true },
    { number: 8, headRefName: 'fix/bar', state: 'OPEN', isCrossRepository: true },
    { number: 7, headRefName: 'fix/baz', state: 'MERGED', isCrossRepository: false },
    { number: 6, headRefName: 'fix/baz', state: 'CLOSED', isCrossRepository: false },
  ]);
  assert.equal(guards.finishedPrs.has('fix/foo'), false);
  assert.equal(guards.openPrBranches.has('fix/bar'), true);
  assert.deepEqual(guards.finishedPrs.get('fix/baz'), { number: 7, state: 'MERGED' });
});

test('a git checkout nested under an ignored path is found; node_modules is not searched', async (t) => {
  const { root } = repoWithWorktrees();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const merged = path.join(root, 'merged');
  assert.equal(await nestedGitCheckout(merged), null);
  execFileSync('git', ['init', '-q', path.join(merged, 'node_modules', 'dep')]);
  assert.equal(await nestedGitCheckout(merged), null);
  writeFileSync(path.join(merged, '.gitignore'), 'projects/\n');
  execFileSync('git', ['init', '-q', path.join(merged, 'projects', 'private')]);
  assert.equal(await nestedGitCheckout(merged), path.join(merged, 'projects', 'private', '.git'));
});
