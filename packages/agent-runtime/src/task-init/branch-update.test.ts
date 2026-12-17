import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { before, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  assertCIFixScope,
  BranchMaintenanceRefusal,
  executeOrdinaryBranchMaintenance,
  inspectBranchMaintenance,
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

// A clone with `main` and a pushed `child` one commit ahead of it. Git builds it once per
// file before the cases; each case gets an in-process copy (origin is `../remote.git`).
const run = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
let template = '';
before(() => {
  const built = mkdtempSync(path.join(tmpdir(), 'branch-push-template-'));
  process.once('exit', () => rmSync(built, { recursive: true, force: true }));
  const seed = path.join(built, 'repo');
  run(built, 'init', '-q', '--bare', '-b', 'main', 'remote.git');
  run(built, 'init', '-q', '-b', 'main', 'repo');
  for (const [key, value] of [
    ['user.name', 'Fixture'],
    ['user.email', 'fixture@example.test'],
    ['commit.gpgsign', 'false'],
    ['core.hooksPath', '/dev/null'],
    ['remote.origin.url', '../remote.git'],
    ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
  ])
    run(seed, 'config', key, value);
  writeFileSync(path.join(seed, 'base'), 'base\n');
  run(seed, 'add', '.');
  run(seed, 'commit', '-qm', 'base');
  run(seed, 'checkout', '-qb', 'child');
  writeFileSync(path.join(seed, 'child'), 'child\n');
  run(seed, 'add', '.');
  run(seed, 'commit', '-qm', 'child');
  run(seed, 'push', '-q', 'origin', 'main', 'child');
  run(seed, 'fetch', '-q', 'origin');
  template = built;
});

function ordinaryFixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), 'branch-push-modes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(template, root, { recursive: true });
  const repo = path.join(root, 'repo');
  const remote = path.join(root, 'remote.git');
  const git = (...args: string[]) => run(repo, ...args);
  const commit = (name: string) => {
    writeFileSync(path.join(repo, name), `${name}\n`);
    git('add', '--', name);
    git('commit', '-qm', name);
    return git('rev-parse', 'HEAD');
  };
  const remoteHead = (branch: string) =>
    run(root, '--git-dir', remote, 'rev-parse', `refs/heads/${branch}`);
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
  // The receipt a previous run left: its push published a worker commit, so the remote
  // moved past the lease (`remoteHeadSha`) its operation was inspected with.
  const source = f.git('rev-parse', 'HEAD');
  const base = f.git('rev-parse', 'main');
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const operation = inspectBranchMaintenance({
    id: `ordinary-${digest(JSON.stringify([path.resolve(f.repo), 'child', 'main']))}`,
    ownerRunId: 'ordinary',
    project: '',
    repo: f.repo,
    branch: 'child',
    baseRef: 'main',
    kind: 'rebase',
    authority: { headSha: source, comparisonBaseSha: base, replayBoundarySha: base },
  });
  const published = f.commit('first-fix');
  f.git('push', '-q', 'origin', 'child');
  writeFileSync(
    path.join(f.repo, '.git', `farmslot-branch-${digest(operation.id)}.json`),
    JSON.stringify({
      operationHash: digest(JSON.stringify(operation)),
      operation,
      sourceHeadSha: source,
      replayHeadSha: source,
      boundarySha: base,
      phase: 'completed',
      rebaseResultSha: source,
      resultHeadSha: published,
      pushedHeadSha: published,
    }),
  );
  // This run's guard meets that receipt; the fix it then pushes needs a fresh lease.
  assert.equal(executeOrdinaryBranchMaintenance(f.request), published);
  const fix = f.commit('fix');
  pushOrdinaryBranchMaintenance(f.request);
  assert.equal(f.remoteHead('child'), fix);
});

test('a directed push refuses an unknown mode before touching the checkout', () => {
  assert.throws(
    () =>
      pushDirectedBranch({
        kind: 'ordinary',
        repo: path.join(tmpdir(), 'no-such-checkout'),
        branch: 'child',
        baseRef: 'main',
        // @ts-expect-error 'rebase' is not a BranchPushMode
        mode: 'rebase',
      }),
    { code: 'PUSH_MODE_INVALID' },
  );
});

test('directed fast-forward and merge pushes accept only what they name', (t) => {
  const f = ordinaryFixture(t);
  const directed = (mode: 'fast-forward' | 'merge') => pushDirectedBranch({ ...f.request, mode });
  // A plain fast-forward needs no guarded execute receipt.
  const fix = f.commit('fix');
  assert.equal(directed('fast-forward'), fix);
  assert.equal(f.remoteHead('child'), fix);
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
});

test('branch-update.mjs push forwards a new-branch mode that never claims an existing branch', (t) => {
  const f = ordinaryFixture(t);
  const script = fileURLToPath(new URL('../../scripts/branch-update.mjs', import.meta.url));
  const request = { ...f.request, branch: 'follow/up', mode: 'new-branch' as const };
  f.git('checkout', '-qb', 'follow/up');
  const head = f.commit('follow-up');
  const created = spawnSync(process.execPath, [script, 'push', JSON.stringify(request)], {
    encoding: 'utf8',
  });
  assert.equal(created.status, 0, created.stderr);
  assert.equal(JSON.parse(created.stdout), head);
  assert.equal(f.remoteHead('follow/up'), head);
  // A retry at the same commit finds the branch up to date: that is not a creation.
  assert.throws(() => pushDirectedBranch(request), { code: 'PUSH_REFUSED' });
  f.commit('again');
  assert.throws(() => pushDirectedBranch(request), { code: 'PUSH_REFUSED' });
  assert.equal(f.remoteHead('follow/up'), head);
});
