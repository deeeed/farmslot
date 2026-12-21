import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { Methods, type NativeSessionInfo } from '@farmslot/protocol';

import type { NativeSessionClient } from './client.js';
import {
  CwdGitCache,
  limiter,
  repoFromCommonDir,
  repoFromRemoteUrl,
  withCwdGit,
} from './cwd-git.js';
import { NativeSessionManager } from './manager.js';
import { routeNativeSession } from './service.js';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'cwd-git-')));
after(() => rmSync(root, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    encoding: 'utf8',
  }).trim();

function repo(dir: string, origin?: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '--quiet', '--initial-branch=main');
  git(
    dir,
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t',
    'commit',
    '--quiet',
    '--allow-empty',
    '-m',
    'init',
  );
  if (origin) git(dir, 'remote', 'add', 'origin', origin);
  return dir;
}

test('remote URLs resolve to their owner/repo path', () => {
  const cases: Array<[string, string | undefined]> = [
    ['github.com-deeeed:deeeed/farmslot.git', 'deeeed/farmslot'],
    ['git@github.com:MetaMask/metamask-mobile.git', 'MetaMask/metamask-mobile'],
    ['ssh://git@github.com/owner/repo.git', 'owner/repo'],
    ['https://github.com/owner/repo', 'owner/repo'],
    ['https://user@github.com/owner/repo.git/', 'owner/repo'],
    ['https://gitlab.com/group/sub/repo.git', 'group/sub/repo'],
    ['/srv/git/repo.git', undefined],
    ['../sibling', undefined],
  ];
  for (const [url, expected] of cases) assert.equal(repoFromRemoteUrl(url), expected, url);
});

test('common dirs resolve to the main checkout folder', () => {
  assert.equal(repoFromCommonDir('/Users/a/dev/farmslot/.git'), 'farmslot');
  assert.equal(repoFromCommonDir('/srv/git/tool.git'), 'tool');
});

test('real checkouts: origin, linked worktree, no remote, detached, non-git and deleted dirs', async () => {
  const main = repo(path.join(root, 'dev', 'farmslot'), 'github.com-deeeed:deeeed/farmslot.git');
  const worktree = path.join(root, 'dev', 'farmslot-worktrees', 'feat-x-1');
  git(main, 'worktree', 'add', '--quiet', '-b', 'feat/x', worktree);
  const local = repo(path.join(root, 'dev', 'scratch'));
  const linkedLocal = path.join(root, 'dev', 'scratch-worktrees', 'feat-y');
  git(local, 'worktree', 'add', '--quiet', '-b', 'feat/y', linkedLocal);
  const detached = repo(path.join(root, 'dev', 'detached'), 'https://github.com/o/detached.git');
  const sha = git(detached, 'rev-parse', '--short', 'HEAD');
  git(detached, 'checkout', '--quiet', '--detach');
  const plain = path.join(root, 'plain');
  mkdirSync(plain);
  const nested = path.join(main, 'packages', 'x');
  mkdirSync(nested, { recursive: true });

  const cache = new CwdGitCache();
  assert.deepEqual(await cache.read(main), { repo: 'deeeed/farmslot', branch: 'main' });
  assert.deepEqual(await cache.read(nested), { repo: 'deeeed/farmslot', branch: 'main' });
  // A linked worktree groups under its repository, never the worktree folder.
  assert.deepEqual(await cache.read(worktree), { repo: 'deeeed/farmslot', branch: 'feat/x' });
  assert.deepEqual(await cache.read(local), { repo: 'scratch', branch: 'main' });
  assert.deepEqual(await cache.read(linkedLocal), { repo: 'scratch', branch: 'feat/y' });
  assert.deepEqual(await cache.read(detached), { repo: 'o/detached', branch: sha });
  const unborn = path.join(root, 'dev', 'unborn');
  mkdirSync(unborn);
  git(unborn, 'init', '--quiet', '--initial-branch=trunk');
  assert.deepEqual(await cache.read(unborn), { repo: 'unborn', branch: 'trunk' });
  assert.equal(await cache.read(plain), undefined);
  assert.equal(await cache.read(path.join(root, 'missing')), undefined);
  assert.equal(await cache.read('relative/dir'), undefined);
  for (const cwd of [undefined, null, 42, ''])
    assert.equal(await cache.read(cwd), undefined, String(cwd));

  const rows = await withCwdGit([
    { id: 'a', cwd: worktree },
    { id: 'b', cwd: plain },
  ]);
  assert.deepEqual(rows, [
    { id: 'a', cwd: worktree, cwdGit: { repo: 'deeeed/farmslot', branch: 'feat/x' } },
    { id: 'b', cwd: plain },
  ]);
});

test('a stale entry answers from cache and refreshes in the background', async () => {
  const dir = repo(path.join(root, 'ttl'));
  let now = 0;
  const cache = new CwdGitCache(() => now, 1_000);
  assert.deepEqual(await cache.read(dir), { repo: 'ttl', branch: 'main' });
  git(dir, 'checkout', '--quiet', '-b', 'next');
  now = 500;
  assert.deepEqual(await cache.read(dir), { repo: 'ttl', branch: 'main' }, 'fresh entry is cached');
  now = 2_000;
  assert.deepEqual(await cache.read(dir), { repo: 'ttl', branch: 'main' }, 'stale answers at once');
  for (let i = 0; i < 100; i++) {
    if ((await cache.read(dir))?.branch === 'next') break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(await cache.read(dir), { repo: 'ttl', branch: 'next' });
  rmSync(dir, { recursive: true, force: true });
  now = 4_000;
  void cache.read(dir);
  for (let i = 0; i < 100 && (await cache.read(dir)); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(await cache.read(dir), undefined, 'a deleted checkout loses its identity');
});

const fixture = `#!${process.execPath}
if(process.argv.includes('--version')) {console.log('fixture 1');process.exit(0)}
const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);
 if(m.method==='initialize')send({id:m.id,result:{}});
 if(m.method==='thread/start'||m.method==='thread/resume')send({id:m.id,result:{thread:{id:'t-'+Date.now()}}});
});`;

test('native.session create, list and read carry the host-detected cwdGit', async (t) => {
  const main = repo(path.join(root, 'route', 'app'), 'git@github.com:o/app.git');
  const worktree = path.join(root, 'route', 'app-worktrees', 'feat-z');
  git(main, 'worktree', 'add', '--quiet', '-b', 'feat/z', worktree);
  const bin = path.join(root, 'route', 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'codex'), fixture);
  chmodSync(path.join(bin, 'codex'), 0o700);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${oldPath ?? ''}`;
  const manager = new NativeSessionManager(path.join(root, 'route', 'state'));
  let id = '';
  t.after(async () => {
    if (id) await manager.close('owner', id);
    process.env.PATH = oldPath;
  });
  const expected = { repo: 'o/app', branch: 'feat/z' };
  // The host's in-process manager behind the client surface the route uses; no IPC daemon.
  const host: Pick<NativeSessionClient, 'executionNodeId' | 'create' | 'list' | 'read'> = {
    executionNodeId: 'local',
    create: (owner, params) => manager.create(owner, params),
    list: async (owner, sessionId) => manager.list(owner, sessionId),
    read: async (owner, sessionId, after, limit) => manager.read(owner, sessionId, after, limit),
  };
  const route = (method: string, params: object) =>
    routeNativeSession(host as NativeSessionClient, 'owner', method, params);
  const created = (await route(Methods.NATIVE_SESSION_CREATE, {
    runner: 'codex',
    cwd: worktree,
  })) as {
    session: NativeSessionInfo;
  };
  id = created.session.id;
  assert.deepEqual(created.session.cwdGit, expected);
  const list = (await route(Methods.NATIVE_SESSION_LIST, {})) as { sessions: NativeSessionInfo[] };
  assert.deepEqual(list.sessions.find((s) => s.id === id)?.cwdGit, expected);
  const read = (await route(Methods.NATIVE_SESSION_READ, { sessionId: id, limit: 1 })) as {
    session: NativeSessionInfo;
  };
  assert.deepEqual(read.session.cwdGit, expected);
});

test('the probe limiter never runs more than its bound, and drains every waiter', async () => {
  const limit = limiter(4);
  let active = 0;
  let peak = 0;
  const gates: Array<() => void> = [];
  const runs = Array.from({ length: 10 }, (_, i) =>
    limit(async () => {
      peak = Math.max(peak, ++active);
      await new Promise<void>((resolve) => gates.push(resolve));
      active--;
      return i;
    }),
  );
  for (let opened = 0; opened < 10; opened++) {
    while (!gates.length) await new Promise((resolve) => setImmediate(resolve));
    assert.ok(active <= 4, `active ${active}`);
    gates.shift()?.();
  }
  assert.deepEqual(await Promise.all(runs), [...Array(10).keys()]);
  assert.equal(peak, 4);
});

test('a warm read answers from cache without probing again', async (t) => {
  const dirs = Array.from({ length: 8 }, (_, i) => repo(path.join(root, 'many', `r${i}`)));
  const cache = new CwdGitCache();
  let started = performance.now();
  const cold = await Promise.all(dirs.map((dir) => cache.read(dir)));
  const coldMs = performance.now() - started;
  assert.deepEqual(
    cold.map((value) => value?.repo),
    dirs.map((dir) => path.basename(dir)),
  );
  // Within the TTL a probe would now see no repository, so a cached answer proves no re-probe.
  for (const dir of dirs) rmSync(path.join(dir, '.git'), { recursive: true, force: true });
  started = performance.now();
  const warm = await Promise.all(dirs.map((dir) => cache.read(dir)));
  const warmMs = performance.now() - started;
  assert.deepEqual(warm, cold);
  t.diagnostic(`8 checkouts: cold ${coldMs.toFixed(0)}ms, warm ${warmMs.toFixed(2)}ms`);
});
