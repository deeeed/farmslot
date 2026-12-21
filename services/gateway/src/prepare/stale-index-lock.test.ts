import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { UNLOCK_STALE_INDEX_LOCK_COMMAND } from './stale-index-lock.js';

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'stale-index-lock-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8' }).trim();
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(
    repo,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@example.invalid',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'base',
  );
  const linked = path.join(root, 'linked');
  git(repo, 'worktree', 'add', '-q', '--detach', linked);
  return {
    root,
    repo,
    linked,
    git,
    lockOf: (cwd: string) =>
      git(cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'index.lock'),
  };
}

/** What a killed Git command leaves: a lock no process will ever release. */
function leaveLock(lock: string, ageSeconds = 60) {
  writeFileSync(lock, 'partial index');
  const at = new Date(Date.now() - ageSeconds * 1000);
  utimesSync(lock, at, at);
}

function unlock(cwd: string, options: { shell?: string; path?: string } = {}) {
  const result = spawnSync(options.shell ?? 'bash', ['-c', UNLOCK_STALE_INDEX_LOCK_COMMAND], {
    cwd,
    encoding: 'utf8',
    env: { ...env, ...(options.path ? { PATH: options.path } : {}) },
  });
  assert.equal(result.status, 0, result.stderr);
  return result;
}

async function liveProcess(t: TestContext, command: string, args: string[], cwd: string) {
  const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  const stop = async () => {
    if (!child.stdin.writableEnded) child.stdin.end();
    await closed;
  };
  t.after(stop);
  return { child, stop };
}

/** A Git process that answered once and now waits on its stdin. */
async function liveGit(t: TestContext, args: string[], cwd: string) {
  const { child, stop } = await liveProcess(t, 'git', [...args, 'cat-file', '--batch'], cwd);
  child.stdin.write('HEAD\n');
  await once(child.stdout, 'data');
  return stop;
}

test('the lock of a Git command killed in the middle is removed, and checkouts work again', async (t) => {
  const { repo, git, lockOf } = fixture(t);
  const lock = lockOf(repo);
  const writer = spawn('git', ['-C', repo, 'update-index', '--index-info'], { env });
  const closed = once(writer, 'close');
  t.after(() => writer.kill('SIGKILL'));
  const deadline = Date.now() + 3000;
  while (!existsSync(lock)) {
    assert.ok(writer.exitCode === null && Date.now() < deadline, 'Git takes the lock');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  unlock(repo);
  assert.ok(existsSync(lock), 'the live writer keeps its lock');
  writer.kill('SIGKILL');
  await closed;
  assert.throws(() => git(repo, 'checkout', '-q', '-b', 'replay'), /index\.lock': File exists/);

  assert.match(unlock(repo).stderr, /Removed orphaned Git index lock/);
  assert.equal(existsSync(lock), false);
  git(repo, 'checkout', '-q', '-b', 'replay');
});

test('a linked worktree clears its own lock and never its siblings', (t) => {
  const { repo, linked, lockOf } = fixture(t);
  const [main, own] = [lockOf(repo), lockOf(linked)];
  assert.match(own, /\/\.git\/worktrees\//);
  leaveLock(main);
  leaveLock(own);
  unlock(linked, { shell: '/bin/sh' });
  assert.equal(existsSync(own), false);
  assert.ok(existsSync(main));
});

type Naming = (paths: { root: string; repo: string; linked: string }) => {
  checkout: string;
  args: string[];
  cwd: string;
};
const LIVE_GIT: Record<string, Naming> = {
  'inside the checkout': ({ repo }) => ({ checkout: repo, args: [], cwd: repo }),
  'sent there with -C': ({ root, repo }) => ({ checkout: repo, args: ['-C', repo], cwd: root }),
  'only naming the git dir': ({ root, repo }) => ({
    checkout: repo,
    args: [`--git-dir=${repo}/.git`],
    cwd: root,
  }),
  'naming it by a relative path': ({ root, repo }) => ({
    checkout: repo,
    args: [`--git-dir=${path.relative(root, repo)}/.git`],
    cwd: root,
  }),
  'naming a linked worktree by its .git file': ({ root, linked }) => ({
    checkout: linked,
    args: [`--git-dir=${path.relative(root, linked)}/.git`],
    cwd: root,
  }),
  'inside a linked worktree': ({ linked }) => ({ checkout: linked, args: [], cwd: linked }),
};
for (const [name, naming] of Object.entries(LIVE_GIT))
  test(`a live Git process ${name} keeps the lock`, async (t) => {
    const paths = fixture(t);
    const { checkout, args, cwd } = naming(paths);
    const lock = paths.lockOf(checkout);
    const stop = await liveGit(t, args, cwd);
    leaveLock(lock);
    unlock(checkout);
    assert.ok(existsSync(lock));
    await stop();
    unlock(checkout);
    assert.equal(existsSync(lock), false, 'gone with the process');
  });

test('Git at work in another repository does not keep the lock', async (t) => {
  const { root, repo, lockOf } = fixture(t);
  // Same path prefix, as numbered slot checkouts have.
  const other = path.join(root, 'repo-2');
  execFileSync('git', ['clone', '-q', repo, other], { env });
  await liveGit(t, ['-C', other], root);
  await liveGit(t, ['--git-dir=repo-2/.git', '-c', 'a.b=git --git-dir="$1" x'], root);
  leaveLock(lockOf(repo));
  unlock(repo);
  assert.equal(existsSync(lockOf(repo)), false);
});

test('a lock that is recent, or open in any process, is kept', async (t) => {
  const { repo, lockOf } = fixture(t);
  const lock = lockOf(repo);
  leaveLock(lock, 5);
  unlock(repo);
  assert.ok(existsSync(lock), 'recent');

  leaveLock(lock);
  const holder = await liveProcess(
    t,
    'bash',
    ['-c', 'exec 9<"$0"; echo open; read -r _', lock],
    '/',
  );
  await once(holder.child.stdout, 'data');
  unlock(repo);
  assert.ok(existsSync(lock), 'open');
  await holder.stop();
  unlock(repo);
  assert.equal(existsSync(lock), false);
});

test('a check that cannot see the processes or open files keeps the lock', (t) => {
  const { root, repo, lockOf } = fixture(t);
  const lock = lockOf(repo);
  leaveLock(lock);
  const shims = path.join(root, 'shims');
  mkdirSync(shims);
  const withShim = (program: string, body: string) => {
    const file = path.join(shims, program);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    unlock(repo, { path: `${shims}:${process.env.PATH}` });
    assert.ok(existsSync(lock), `${program}: ${body}`);
    rmSync(file);
  };
  withShim('ps', 'exit 1');
  withShim('ps', 'exit 0');
  withShim('lsof', 'exit 1');
  withShim('lsof', 'echo "lsof: permission denied" >&2; exit 1');
  unlock(repo);
  assert.equal(existsSync(lock), false);
});

test('a live Git process whose arguments cannot be read keeps the lock', async (t) => {
  const { root, repo, lockOf } = fixture(t);
  const lock = lockOf(repo);
  const other = path.join(root, 'elsewhere');
  execFileSync('git', ['clone', '-q', repo, other], { env });
  const stop = await liveGit(t, ['-C', other], root);
  leaveLock(lock);
  const shims = path.join(root, 'shims');
  mkdirSync(shims);
  // Lists the processes, then answers nothing about any one of them.
  writeFileSync(
    path.join(shims, 'ps'),
    `#!/bin/sh\ncase "$*" in *args=*) exit 1 ;; esac\nPATH=/usr/bin:/bin exec ps "$@"\n`,
    { mode: 0o755 },
  );
  const shimmed = { path: `${shims}:${process.env.PATH}` };
  unlock(repo, shimmed);
  assert.ok(existsSync(lock));
  await stop();
  unlock(repo);
  assert.equal(existsSync(lock), false);
});
