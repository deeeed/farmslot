import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  assertCIFixScope,
  BranchMaintenanceRefusal,
  executeOrdinaryBranchMaintenance,
  normalizeMaintenanceBranch,
  pushBranchMaintenance,
  pushOrdinaryBranchMaintenance,
  verifyCIFixScope,
} from './branch-update.js';
import { scopeFixture } from './branch-update.test-support.js';
import { pushDirectedBranch } from './branch-update-push-modes.js';

test('normalizes only equivalent explicit remote branch names', () => {
  assert.equal(normalizeMaintenanceBranch('refs/remotes/origin/feat/base'), 'feat/base');
  assert.equal(normalizeMaintenanceBranch('refs/heads/feat/base'), 'feat/base');
  assert.equal(normalizeMaintenanceBranch('origin/feat/base'), 'feat/base');
  assert.equal(normalizeMaintenanceBranch('feature/origin/base'), 'feature/origin/base');
  assert.equal(normalizeMaintenanceBranch('refs/heads/origin/feat'), 'origin/feat');
  assert.equal(normalizeMaintenanceBranch('refs/remotes/origin/origin/feat'), 'origin/feat');
});

test('CI fix push refuses workflow changes outside the original PR files', (t) => {
  const { repo, git, headSha, operation, request, scope } = scopeFixture(t);
  mkdirSync(path.join(repo, '.github/workflows'), { recursive: true });
  writeFileSync(path.join(repo, '.github/workflows/validate.yml'), 'timeout-minutes: 60\n');
  git('add', '.');
  git('commit', '-qm', 'change timeout');
  assert.throws(
    () => pushBranchMaintenance(operation, scope),
    (error: unknown) => {
      assert.ok(error instanceof BranchMaintenanceRefusal);
      assert.equal(error.code, 'CI_FIX_OUT_OF_SCOPE');
      assert.equal(
        error.message,
        'Branch maintenance refused: CI_FIX_OUT_OF_SCOPE: .github/workflows/validate.yml',
      );
      return true;
    },
  );
  assert.throws(() => pushOrdinaryBranchMaintenance(request, scope), {
    code: 'CI_FIX_OUT_OF_SCOPE',
    message: 'Branch maintenance refused: CI_FIX_OUT_OF_SCOPE: .github/workflows/validate.yml',
  });
  assert.equal(git('ls-remote', 'origin', 'refs/heads/fix/product').split('\t')[0], headSha);
  git('push', '-q', 'origin', 'HEAD');
  assert.throws(
    () => verifyCIFixScope({ ...request, operation, scope, headSha: git('rev-parse', 'HEAD') }),
    {
      code: 'CI_FIX_OUT_OF_SCOPE',
      message: 'Branch maintenance refused: CI_FIX_OUT_OF_SCOPE: .github/workflows/validate.yml',
    },
  );
});

test('scope captures renamed paths against the publication merge base and allows owned fixes', (t) => {
  const { repo, git, headSha, request, scope } = scopeFixture(t);
  assert.deepEqual(scope, {
    baseRef: 'main',
    headSha,
    ownedFiles: ['old.ts', 'product.ts', 'renamed.ts'],
  });
  writeFileSync(path.join(repo, 'product.ts'), 'fixed product\n');
  git('commit', '-qam', 'fix product');
  pushOrdinaryBranchMaintenance(request, scope);
  assert.equal(
    git('ls-remote', 'origin', 'refs/heads/fix/product').split('\t')[0],
    git('rev-parse', 'HEAD'),
  );
  verifyCIFixScope({ ...request, scope, headSha: git('rev-parse', 'HEAD') });
});

test('scope rejects a reverted unrelated edit and an unpublished completion', (t) => {
  const { repo, git, request, scope } = scopeFixture(t);
  writeFileSync(path.join(repo, 'unrelated.ts'), 'unrelated\n');
  git('add', '.');
  git('commit', '-qm', 'unrelated');
  git('revert', '--no-edit', 'HEAD');
  const headSha = git('rev-parse', 'HEAD');
  assert.throws(() => assertCIFixScope(repo, scope, headSha), {
    code: 'CI_FIX_OUT_OF_SCOPE',
    message: 'Branch maintenance refused: CI_FIX_OUT_OF_SCOPE: unrelated.ts',
  });
  assert.throws(() => verifyCIFixScope({ ...request, scope, headSha }), {
    code: 'CI_FIX_NOT_PUSHED',
    message: 'Branch maintenance refused: CI_FIX_NOT_PUSHED',
  });
});

// A clone with `main` and a pushed `child` one commit ahead of it.
function ordinaryFixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'branch-push-modes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const remote = path.join(root, 'remote.git');
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, repo], { stdio: 'pipe' });
  for (const [key, value] of [
    ['user.name', 'Fixture'],
    ['user.email', 'fixture@example.test'],
    ['commit.gpgsign', 'false'],
    ['core.hooksPath', '/dev/null'],
  ])
    git('config', key, value);
  const commit = (name: string) => {
    writeFileSync(path.join(repo, name), `${name}\n`);
    git('add', '--', name);
    git('commit', '-qm', name);
    return git('rev-parse', 'HEAD');
  };
  git('checkout', '-qb', 'main');
  commit('base');
  git('push', '-q', 'origin', 'main');
  git('checkout', '-qb', 'child');
  commit('child');
  git('push', '-q', 'origin', 'child');
  const remoteHead = (branch: string) =>
    execFileSync('git', ['--git-dir', remote, 'rev-parse', `refs/heads/${branch}`], {
      encoding: 'utf8',
    }).trim();
  const advanceMain = () => {
    git('checkout', '-q', 'main');
    const next = commit(`main-${Date.now()}`);
    git('push', '-q', 'origin', 'main');
    git('checkout', '-q', 'child');
    return next;
  };
  const request = { kind: 'ordinary' as const, repo, branch: 'child', baseRef: 'main' };
  return { repo, git, commit, remoteHead, advanceMain, request };
}

test('ordinary execute rebinds a published receipt so the next fix push takes a fresh lease', (t) => {
  const f = ordinaryFixture(t);
  f.advanceMain();
  executeOrdinaryBranchMaintenance(f.request);
  pushOrdinaryBranchMaintenance(f.request);
  const published = f.remoteHead('child');
  assert.equal(published, f.git('rev-parse', 'HEAD'));
  // A later run's guard meets the receipt the previous run already pushed.
  assert.equal(executeOrdinaryBranchMaintenance(f.request), published);
  const fix = f.commit('fix');
  pushOrdinaryBranchMaintenance(f.request);
  assert.equal(f.remoteHead('child'), fix);
});

test('directed fast-forward and merge pushes accept only what they name', (t) => {
  const f = ordinaryFixture(t);
  const directed = (mode: 'fast-forward' | 'merge') => pushDirectedBranch({ ...f.request, mode });
  // A plain fast-forward needs no guarded execute receipt.
  const fix = f.commit('fix');
  assert.equal(directed('fast-forward'), fix);
  assert.equal(f.remoteHead('child'), f.git('rev-parse', 'HEAD'));
  // An operator-directed merge of the publication base.
  f.advanceMain();
  f.git('merge', '-q', '--no-edit', 'origin/main');
  assert.throws(() => directed('fast-forward'), { code: 'UNVERIFIED_MERGE' });
  assert.equal(directed('merge'), f.git('rev-parse', 'HEAD'));
  assert.equal(f.remoteHead('child'), f.git('rev-parse', 'HEAD'));
  // A merge that brings in anything but the base is refused, as is a rewritten branch.
  f.git('checkout', '-qb', 'side', 'main~1');
  f.commit('side');
  f.git('checkout', '-q', 'child');
  f.git('merge', '-q', '--no-edit', 'side');
  assert.throws(() => directed('merge'), { code: 'UNVERIFIED_MERGE' });
  f.git('reset', '-q', '--hard', 'HEAD~2');
  f.commit('rewritten');
  assert.throws(() => directed('fast-forward'), { code: 'PUSH_NOT_FAST_FORWARD' });
  assert.throws(() => pushDirectedBranch({ ...f.request, mode: 'rebase' as 'merge' }), {
    code: 'PUSH_MODE_INVALID',
  });
});

test('branch-update.mjs push forwards a new-branch mode that never replaces a remote branch', (t) => {
  const f = ordinaryFixture(t);
  const script = fileURLToPath(new URL('../../scripts/branch-update.mjs', import.meta.url));
  const push = (branch: string) =>
    spawnSync(
      process.execPath,
      [script, 'push', JSON.stringify({ ...f.request, branch, mode: 'new-branch' })],
      { encoding: 'utf8' },
    );
  f.git('checkout', '-qb', 'follow/up');
  const head = f.commit('follow-up');
  const created = push('follow/up');
  assert.equal(created.status, 0, created.stderr);
  assert.equal(JSON.parse(created.stdout), head);
  assert.equal(f.remoteHead('follow/up'), head);
  f.commit('again');
  const refused = push('follow/up');
  assert.equal(refused.status, 2);
  assert.equal(JSON.parse(refused.stderr).code, 'PUSH_REFUSED');
  assert.equal(f.remoteHead('follow/up'), head);
});
