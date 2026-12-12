import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { SlotVars } from '../../core/config.js';
import { claimSlotStatusIf } from '../../core/state.js';
import { shellQuote } from '../../core/tmux.js';
import { farmslotRoot } from '../../projects/repo-root.js';

import { resetSlotRepoToIdle } from './slot-tracking.js';

async function reset(...args: Parameters<typeof resetSlotRepoToIdle>) {
  await claimSlotStatusIf(args[0].slotId, () => true, {
    lifecycle: 'ready',
    phase: 'idle',
    agent: 'idle',
  });
  return resetSlotRepoToIdle(...args);
}

function git(cwd: string, ...args: string[]) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=.git/hooks', ...args], {
    cwd,
    encoding: 'utf8',
  });
  assert.equal(
    result.status,
    0,
    `git ${args.join(' ')} failed\nstdout=${result.stdout}\nstderr=${result.stderr}`,
  );
  return result.stdout.trim();
}

function slotVars(remoteRepo: string, session: string): SlotVars {
  return {
    machine: 'macwork',
    platform: 'macos',
    host: 'localhost',
    sshUser: 'deeeed',
    osType: 'darwin',
    claudePath: '',
    codexPath: '',
    opencodePath: '',
    cursorPath: '',
    grokPath: '',
    dispatchCmd: '',
    recycleCmd: '',
    repo: remoteRepo,
    remoteRepo,
    slotMode: 'dispatch',
    slotEnabled: true,
    sshTarget: 'localhost',
    projectName: 'farmslot-farm',
    slotId: `macwork-${session}`,
    session,
    resourceVars: {},
  };
}

function initPrimaryRepo(primary: string, bareRemote: string) {
  mkdirSync(primary, { recursive: true });
  mkdirSync(bareRemote, { recursive: true });
  git(primary, 'init', '-q');
  git(primary, 'config', 'user.email', 'test@example.com');
  git(primary, 'config', 'user.name', 'Test');
  writeFileSync(path.join(primary, 'README.md'), 'base\n');
  git(primary, 'add', 'README.md');
  git(primary, 'commit', '-qm', 'init');
  git(primary, 'branch', '-M', 'main');
  git(bareRemote, 'init', '--bare', '-q');
  git(primary, 'remote', 'add', 'origin', bareRemote);
  git(primary, 'push', '-u', 'origin', 'main');
}

test('resetSlotRepoToIdle returns linked worktree to tracking branch @ origin/main', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'farmslot-slot-tracking-'));
  const primary = path.join(root, 'primary');
  const bareRemote = path.join(root, 'origin.git');
  const worktree = path.join(root, 'wt');
  try {
    initPrimaryRepo(primary, bareRemote);
    git(primary, 'worktree', 'add', '-b', 'wt/ff-2', worktree, 'main');
    git(worktree, 'checkout', '-b', 'feat/demo');
    writeFileSync(path.join(worktree, 'README.md'), 'feature\n');
    git(worktree, 'add', 'README.md');
    git(worktree, 'commit', '-qm', 'feature');

    await claimSlotStatusIf(slotVars(worktree, 'ff-2').slotId, () => true, {
      lifecycle: 'ready',
      agent: 'idle',
      phase: 'idle',
    });
    const result = await reset(
      slotVars(worktree, 'ff-2'),
      { slot_tracking_branch: 'wt/{{session}}' },
      undefined,
      'main',
      { linkedWorktree: true },
    );

    assert.equal(result.trackingBranch, 'wt/ff-2');
    assert.equal(result.previousBranch, 'feat/demo');
    assert.equal(result.linkedWorktree, true);
    assert.equal(git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD'), 'wt/ff-2');
    assert.equal(git(worktree, 'rev-parse', 'HEAD'), git(worktree, 'rev-parse', 'origin/main'));
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('resetSlotRepoToIdle refuses to reset the gateway operator root (no destructive git runs)', async () => {
  // A local slot whose repo resolves to farmslotRoot (e.g. a `*-fs-main` slot or
  // `repo: "."`) must be rejected BEFORE any checkout/clean/reset touches the
  // control-plane working tree. We point the slot at the real operator root; the
  // guard throws before running git, so the operator repo is never mutated.
  await assert.rejects(
    reset(slotVars(farmslotRoot(), 'fs-main'), {}, undefined, 'main', {
      linkedWorktree: false,
    }),
    /operator root/,
  );
});

test('resetSlotRepoToIdle refuses a slot pointing at a SUBDIRECTORY of the operator root', async () => {
  // A local slot misconfigured to point inside the operator checkout (e.g.
  // repo: "services/gateway") shares the same git worktree — `git -C <subdir>
  // reset --hard` would still nuke the operator tree. The guard resolves the
  // owning worktree root (git rev-parse --show-toplevel) and rejects it.
  const subdir = path.join(farmslotRoot(), 'services');
  await assert.rejects(
    reset(slotVars(subdir, 'fs-sub'), {}, undefined, 'main', {
      linkedWorktree: false,
    }),
    /operator root/,
  );
});

test('resetSlotRepoToIdle returns primary clone to default branch @ origin/main', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'farmslot-slot-tracking-'));
  const primary = path.join(root, 'primary');
  const bareRemote = path.join(root, 'origin.git');
  try {
    initPrimaryRepo(primary, bareRemote);
    git(primary, 'checkout', '-b', 'feat/demo');
    writeFileSync(path.join(primary, 'README.md'), 'feature\n');
    git(primary, 'add', 'README.md');
    git(primary, 'commit', '-qm', 'feature');

    const result = await reset(slotVars(primary, 'fs-main'), {}, undefined, 'main', {
      linkedWorktree: false,
    });

    assert.equal(result.trackingBranch, 'main');
    assert.equal(result.previousBranch, 'feat/demo');
    assert.equal(result.linkedWorktree, false);
    assert.equal(git(primary, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    assert.equal(git(primary, 'rev-parse', 'HEAD'), git(primary, 'rev-parse', 'origin/main'));
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

test('an operator commit made during fetch refuses the idle reset and remains on HEAD', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'idle-reset-fetch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'slot'),
    remote = path.join(root, 'origin.git');
  initPrimaryRepo(repo, remote);
  git(repo, 'config', 'commit.gpgsign', 'false');
  const expected = git(repo, 'rev-parse', 'HEAD');
  const upload = path.join(root, 'upload.sh');
  writeFileSync(
    upload,
    `#!/bin/sh\nset -e\ngit -C '${repo}' -c core.hooksPath=/dev/null commit --allow-empty -qm 'test: operator commit during fetch'\nexec git-upload-pack "$@"\n`,
  );
  git(repo, 'config', 'remote.origin.uploadpack', `sh ${upload}`);
  await assert.rejects(
    reset(slotVars(repo, 'fetch-race'), {}, undefined, 'main', {
      linkedWorktree: false,
      expect: { headSha: expected, branches: { main: expected } },
    }),
    /changed since inspection/,
  );
  assert.notEqual(git(repo, 'rev-parse', 'HEAD'), expected);
  assert.equal(git(repo, 'log', '-1', '--format=%s'), 'test: operator commit during fetch');
});

test('idle reset clears an old unowned index lock without discard confirmation', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'idle-reset-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'slot');
  initPrimaryRepo(repo, path.join(root, 'origin.git'));
  const head = git(repo, 'rev-parse', 'HEAD');
  const lock = path.join(repo, git(repo, 'rev-parse', '--git-path', 'index.lock'));
  writeFileSync(lock, '');
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  await reset(slotVars(repo, 'stale-lock'), {}, undefined, 'main', {
    expect: { headSha: head, branches: { main: head } },
  });
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
  git(repo, 'update-index', '--refresh');
});

test('idle reset on its target branch clears an unmerged index', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'idle-reset-conflict-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'slot');
  initPrimaryRepo(repo, path.join(root, 'origin.git'));
  git(repo, 'checkout', '-qb', 'topic');
  writeFileSync(path.join(repo, 'README.md'), 'topic\n');
  git(repo, 'commit', '-qam', 'test: topic');
  git(repo, 'checkout', '-q', 'main');
  writeFileSync(path.join(repo, 'README.md'), 'main\n');
  git(repo, 'commit', '-qam', 'test: main');
  assert.equal(spawnSync('git', ['merge', 'topic'], { cwd: repo }).status, 1);
  await reset(slotVars(repo, 'conflict'), {}, undefined, 'main');
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'origin/main'));
});

test('idle refresh repairs an old unowned remote-ref lock before fetching', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'idle-stale-remote-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'slot');
  initPrimaryRepo(repo, path.join(root, 'origin.git'));
  const previous = git(repo, 'rev-parse', 'HEAD');
  git(repo, '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'remote advanced');
  git(repo, 'push', 'origin', 'main');
  git(repo, 'reset', '--hard', previous);
  git(repo, 'update-ref', 'refs/remotes/origin/main', previous);
  const lock = path.join(
    repo,
    git(repo, 'rev-parse', '--git-path', 'refs/remotes/origin/main.lock'),
  );
  writeFileSync(lock, '');
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  await reset(slotVars(repo, 'stale-ref'), {}, undefined, 'main');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'origin/main'));
  git(repo, 'fetch', 'origin', 'main');
});

test('idle refresh turns off git auto-maintenance and removes temporary packs a killed fetch left', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'idle-stale-tmp-pack-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'slot');
  initPrimaryRepo(repo, path.join(root, 'origin.git'));
  const pack = path.join(repo, git(repo, 'rev-parse', '--git-path', 'objects/pack'));
  const stale = path.join(pack, 'tmp_pack_killed');
  const fresh = path.join(pack, 'tmp_pack_receiving');
  writeFileSync(stale, 'partial');
  writeFileSync(fresh, 'partial');
  const hourAgo = new Date(Date.now() - 61 * 60_000);
  utimesSync(stale, hourAgo, hourAgo);
  await reset(slotVars(repo, 'stale-tmp-pack'), {}, undefined, 'main');
  assert.equal(existsSync(stale), false, 'an hour-old temporary pack is removed');
  assert.equal(existsSync(fresh), true, 'a pack still being written is kept');
  assert.equal(git(repo, 'config', '--local', '--get', 'maintenance.auto'), 'false');
  assert.equal(git(repo, 'config', '--local', '--get', 'gc.auto'), '0');
});

test('the idle reset that release, prepare, find-slot and recovery share never prunes remote refs', async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'idle-reset-no-prune-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'slot');
  const origin = path.join(root, 'origin.git');
  initPrimaryRepo(repo, origin);
  git(repo, 'push', 'origin', 'main:refs/heads/feat/merged');
  git(repo, 'fetch', 'origin');
  // A squash-merged PR: origin deleted the branch; release still needs origin/feat/merged.
  git(origin, 'update-ref', '-d', 'refs/heads/feat/merged');
  await reset(slotVars(repo, 'no-prune'), {}, undefined, 'main');
  assert.equal(
    git(repo, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/feat/merged').length,
    40,
  );
});

function timedOperations() {
  const operations: string[] = [];
  const time: NonNullable<Parameters<typeof resetSlotRepoToIdle>[4]>['time'] = (
    operation,
    execute,
  ) => {
    operations.push(operation);
    return execute();
  };
  return { operations, time };
}

function idleRepo(t: { after: (fn: () => void) => void }, prefix: string) {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'slot');
  const origin = path.join(root, 'origin.git');
  initPrimaryRepo(repo, origin);
  git(repo, 'remote', 'set-head', 'origin', 'main');
  const fetches = path.join(root, 'fetches');
  const upload = path.join(root, 'upload.sh');
  writeFileSync(
    upload,
    `#!/bin/sh\necho fetch >> ${shellQuote(fetches)}\nexec git-upload-pack "$@"\n`,
  );
  git(repo, 'config', 'remote.origin.uploadpack', `sh ${shellQuote(upload)}`);
  return { root, repo, origin, fetched: () => existsSync(fetches) };
}

test('an idle slot on origin/main skips the destructive reset', async (t) => {
  const { repo, fetched } = idleRepo(t, 'idle-reset-unchanged-');
  const head = git(repo, 'rev-parse', 'HEAD');
  const { operations, time } = timedOperations();
  const result = await reset(slotVars(repo, 'unchanged'), {}, undefined, 'main', { time });
  assert.equal(result.unchanged, true);
  assert.deepEqual(operations, ['idle-fetch']);
  assert.equal(fetched(), true, 'prepare still fetches');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head);
});

test('release reuses the fetched origin/main without reaching the remote', async (t) => {
  const { repo, fetched } = idleRepo(t, 'idle-reset-no-fetch-');
  const fetchedBase = git(repo, 'rev-parse', 'origin/main');
  git(repo, '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'remote advanced');
  git(repo, 'push', 'origin', 'main');
  git(repo, 'update-ref', 'refs/remotes/origin/main', fetchedBase);
  git(repo, 'checkout', '-qb', 'feat/done');
  const { operations, time } = timedOperations();
  const result = await reset(slotVars(repo, 'no-fetch'), {}, undefined, 'main', {
    fetch: false,
    time,
  });
  assert.equal(result.unchanged, false);
  assert.deepEqual(operations, ['idle-inspect', 'idle-reset']);
  assert.equal(fetched(), false, 'no fetch reached the remote');
  assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), fetchedBase, 'idle on the last fetched origin/main');
});

test('release fetches when the slot never fetched origin/main', async (t) => {
  const { repo, fetched } = idleRepo(t, 'idle-reset-never-fetched-');
  git(repo, 'remote', 'set-head', 'origin', '-d');
  git(repo, 'update-ref', '-d', 'refs/remotes/origin/main');
  const { operations, time } = timedOperations();
  await reset(slotVars(repo, 'never-fetched'), {}, undefined, 'main', { fetch: false, time });
  assert.deepEqual(operations, ['idle-inspect', 'idle-fetch', 'idle-reset']);
  assert.equal(fetched(), true);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'origin/main'));
});

test('a slot on origin/main with an untracked file still resets, even when status hides it', async (t) => {
  const { repo } = idleRepo(t, 'idle-reset-not-idle-');
  git(repo, 'config', 'status.showUntrackedFiles', 'no');
  writeFileSync(path.join(repo, 'scratch.txt'), 'x\n');
  const { operations, time } = timedOperations();
  const result = await reset(slotVars(repo, 'not-idle'), {}, undefined, 'main', { time });
  assert.equal(result.unchanged, false);
  assert.deepEqual(operations, ['idle-fetch', 'idle-reset']);
  assert.equal(existsSync(path.join(repo, 'scratch.txt')), false);
});

test("release clears a killed fetch's stale ref lock, so the next fetch advances origin/main", async (t) => {
  const { repo, fetched } = idleRepo(t, 'idle-reset-release-lock-');
  const fetchedBase = git(repo, 'rev-parse', 'origin/main');
  git(repo, '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'remote advanced');
  git(repo, 'push', '-q', 'origin', 'main');
  const advanced = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'reset', '-q', '--hard', fetchedBase);
  git(repo, 'update-ref', 'refs/remotes/origin/main', fetchedBase);
  const lock = path.join(
    repo,
    git(repo, 'rev-parse', '--git-path', 'refs/remotes/origin/main.lock'),
  );
  writeFileSync(lock, '');
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  await reset(slotVars(repo, 'release-lock'), {}, undefined, 'main', { fetch: false });
  assert.equal(fetched(), false, 'release still does not fetch');
  assert.equal(existsSync(lock), false, 'the stale lock is gone');
  // The next prepare's branch fetch, which runs no lock sweep of its own.
  git(repo, 'fetch', '-q', 'origin', 'main:refs/remotes/origin/main');
  assert.equal(git(repo, 'rev-parse', 'origin/main'), advanced);
});
