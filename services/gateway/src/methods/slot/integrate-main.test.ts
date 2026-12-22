// Integrate-main against real checkouts: what Git's exit status means, and which index lock may go.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import '../../core/hermetic-git.test-support.js';

import type { MergeMainStrategy } from '../../prepare/slot-tracking.js';

import { integrateMain } from './integrate-main.js';

function checkout(t: TestContext, mainFile = 'main.txt') {
  const root = mkdtempSync(path.join(os.tmpdir(), 'integrate-main-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git');
  const repo = path.join(root, 'slot');
  const run = (command: string, cwd = repo) => {
    const { status, stdout, stderr } = spawnSync('bash', ['-c', command], {
      cwd,
      encoding: 'utf8',
    });
    return { exitCode: status ?? 1, stdout, stderr };
  };
  const git = (command: string, cwd?: string) => {
    const result = run(`git ${command}`, cwd);
    assert.equal(result.exitCode, 0, `${command}: ${result.stderr}`);
    return result.stdout.trim();
  };
  git(`init -q --bare --initial-branch=main ${origin}`, root);
  git(`clone -q ${origin} ${repo}`, root);
  for (const [key, value] of [
    ['user.name', 'F'],
    ['user.email', 'f@example.invalid'],
    ['commit.gpgsign', 'false'],
  ])
    git(`config ${key} ${value}`);
  const commit = (file: string, text: string) => {
    writeFileSync(path.join(repo, file), text);
    git('add .');
    git(`commit -qm ${file}`);
  };
  git('checkout -q -B main');
  commit('a.txt', 'a\n');
  git('push -q origin main');
  git('checkout -q -b feat/x');
  commit('work.txt', 'work\n');
  git('push -q origin feat/x');
  git('checkout -q main');
  commit(mainFile, 'from main\n');
  git('push -q origin main');
  git('checkout -q feat/x');
  const steps: string[] = [];
  const integrate = (strategy: MergeMainStrategy, softFail = false) =>
    integrateMain({
      slotId: 'slot-1',
      repo,
      branch: 'feat/x',
      defaultBranch: 'main',
      strategy,
      softFail,
      linkedWorktree: false,
      git: async (_operation, command) => run(command),
      mutateGit: async (_operation, command) => run(command),
      step: (detail) => steps.push(detail),
    });
  const lock = path.join(repo, '.git/index.lock');
  return { git, integrate, lock, steps };
}

for (const strategy of ['merge', 'rebase'] as const) {
  test(`${strategy} clears an orphaned index lock and integrates main`, async (t) => {
    const { git, integrate, lock } = checkout(t);
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(lock, old, old);
    await integrate(strategy);
    git('merge-base --is-ancestor origin/main HEAD');
    assert.equal(git('symbolic-ref --short HEAD'), 'feat/x');
    assert.equal(existsSync(lock), false);
  });

  test(`${strategy} under a lock that may be live fails with Git's reason and keeps the lock`, async (t) => {
    const { git, integrate, lock } = checkout(t);
    const head = git('rev-parse HEAD');
    writeFileSync(lock, '');
    await assert.rejects(integrate(strategy), (error: Error) => {
      assert.match(error.message, new RegExp(`git ${strategy} origin/main failed on slot-1`, 'u'));
      assert.match(error.message, /index\.lock|File exists/u);
      return true;
    });
    assert.equal(existsSync(lock), true);
    assert.equal(git('rev-parse feat/x'), head);
    // A review cannot go back to origin's branch under that lock either, so it fails too.
    await assert.rejects(integrate(strategy, true), /could not go back to origin\/feat\/x/u);
  });

  test(`${strategy} conflicts are the author's to fix, and a review falls back to origin`, async (t) => {
    const { git, integrate, steps } = checkout(t, 'work.txt');
    await assert.rejects(integrate(strategy), /conflict — PR author must rebase\/merge main/u);
    git('checkout -q feat/x');
    await integrate(strategy, true);
    assert.match(steps.at(-1)!, /conflicted — reviewing branch at origin\/feat\/x instead/u);
    assert.equal(git('rev-parse HEAD'), git('rev-parse origin/feat/x'));
  });
}
