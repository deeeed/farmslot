import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { type BlindGitSpec, buildBlindGitCommand, withTrialBrowserLock } from './blind-git.js';

const gitEnv = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'blind-restore-branch-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'ws/product');
  const capsule = path.join(root, 'capsules/run-1');
  mkdirSync(path.join(root, 'home'));
  mkdirSync(repo, { recursive: true });
  const spec: BlindGitSpec = {
    slotId: 'fixture-slot',
    slotEpoch: 1,
    repo,
    capsule,
    runId: 'run-1',
    branch: 'feat/eval-fixture',
    baseSha: 'a'.repeat(40),
    referenceCommits: [],
  };
  return { repo, capsule, spec };
}

test('every blind Git command fits in one Linux argument', (t) => {
  const { spec } = fixture(t);
  // 128 KiB is the kernel's limit; the rest is room for a real slot's paths and siblings.
  for (const command of [
    buildBlindGitCommand('boundary', spec),
    withTrialBrowserLock('true', '/c'),
  ])
    assert.ok(Buffer.byteLength(command) < 96 * 1024, `${Buffer.byteLength(command)} bytes`);
});

for (const [name, commit, drop, kept] of [
  ['unprompted', false, true, false],
  ['prompted', false, false, true],
  ['ahead of its base', true, true, true],
  ['checked out in another worktree', false, true, true],
  ['made again after the first restore', false, true, true],
  ['locked during the first restore', false, true, false],
] as const)
  test(`restoring a trial branch that is ${name} ${kept ? 'keeps' : 'drops'} it`, (t) => {
    const { capsule, repo } = fixture(t);
    const env = { PATH: process.env.PATH, HOME: path.join(repo, '../../home'), ...gitEnv };
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    writeFileSync(path.join(repo, 'value.txt'), 'base\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('branch', 'feat/eval-earlier-run');
    const spec: BlindGitSpec = {
      slotId: 'fixture-slot',
      slotEpoch: 1,
      repo,
      capsule,
      runId: 'run-1',
      branch: 'feat/eval-fixture',
      baseSha: git('rev-parse', 'HEAD'),
      referenceCommits: [],
      dropTrialBranch: drop,
    };
    const run = (action: 'isolate' | 'restore') =>
      execFileSync('bash', ['-c', buildBlindGitCommand(action, spec)], { env, timeout: 30_000 });
    run('isolate');
    if (commit) {
      writeFileSync(path.join(repo, 'value.txt'), 'worker\n');
      git('commit', '-qam', 'worker');
    }
    if (name === 'locked during the first restore') {
      // Only a deletion takes this lock.
      writeFileSync(path.join(capsule, 'original.entry/packed-refs.lock'), '');
      assert.throws(() => run('restore'), /packed-refs/u);
      rmSync(path.join(repo, '.git/packed-refs.lock'));
    }
    run('restore');
    if (name === 'made again after the first restore') git('branch', spec.branch, 'main');
    if (name === 'checked out in another worktree') {
      // As if the drop were still due, with the name in use elsewhere.
      const journal = path.join(capsule, 'state.json');
      const { trialBranchSettled, ...state } = JSON.parse(readFileSync(journal, 'utf8'));
      assert.equal(trialBranchSettled, true);
      writeFileSync(journal, JSON.stringify(state));
      git('worktree', 'add', '-q', '-b', 'feat/eval-fixture', path.join(repo, '../other'), 'main');
      run('restore');
    }
    const branches = git('for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n');
    assert.deepEqual(
      branches,
      [...(kept ? ['feat/eval-fixture'] : []), 'feat/eval-earlier-run', 'main'].sort(),
      name,
    );
    assert.equal(git('status', '--porcelain'), '', name);
    // A second restore of the same trial changes nothing.
    run('restore');
    assert.equal(
      git('for-each-ref', '--format=%(refname:short)', 'refs/heads'),
      branches.join('\n'),
    );
  });
