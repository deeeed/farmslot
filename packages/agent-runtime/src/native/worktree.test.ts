import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { Methods, type NativeSessionInfo } from '@farmslot/protocol';

import { NativeSessionClient } from './client.js';
import { CwdGitCache } from './cwd-git.js';
import { gitIn, setup, stopNativeStack, testRepository } from './durability.test-support.js';
import { routeNativeSession } from './service.js';
import { createSessionWorktree, NATIVE_WORKTREES_DIR } from './worktree.js';

function repository(t: TestContext) {
  const { repo, git } = testRepository();
  const root = mkdtempSync(join(tmpdir(), 'native-worktrees-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  return { repo, git, root };
}
const roomy = { maxCount: 20, minFreeBytes: 0 };

test('two chats started in new worktrees of one repository edit the same file on their own', async (t) => {
  const { repo, git } = repository(t);
  const fixture = setup();
  t.after(() => stopNativeStack(fixture));
  // The worktree comes first, before any host made the state directory.
  const umask = process.umask(0o022);
  t.after(() => process.umask(umask));
  const client = new NativeSessionClient(fixture.root);
  const start = async (workspace: object) => {
    const result = await routeNativeSession(client, 'owner', Methods.NATIVE_SESSION_CREATE, {
      runner: 'codex',
      cwd: repo,
      workspace,
    });
    return (result as { session: NativeSessionInfo }).session;
  };
  const one = await start({ branch: 'chat/one' });
  const two = await start({});
  assert.notEqual(one.cwd, two.cwd);
  for (const session of [one, two])
    assert.ok(session.cwd.startsWith(join(client.root, NATIVE_WORKTREES_DIR)));
  assert.equal(one.cwdGit?.branch, 'chat/one');
  assert.match(two.cwdGit?.branch ?? '', /^farmslot\/chat-/);
  assert.equal(one.cwdGit?.source, repo);

  writeFileSync(join(one.cwd, 'README.md'), 'from one\n');
  writeFileSync(join(two.cwd, 'README.md'), 'from two\n');
  gitIn(one.cwd)('commit', '-qam', 'one');
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), 'base\n');
  assert.equal(readFileSync(join(two.cwd, 'README.md'), 'utf8'), 'from two\n');
  assert.equal(git('show', 'chat/one:README.md'), 'from one\n');
  assert.equal(git('symbolic-ref', '--short', 'HEAD').trim(), 'main');

  // A refused start leaves neither a worktree nor a branch behind.
  const listed = () => git('worktree', 'list', '--porcelain') + git('branch', '--list');
  const before = listed();
  const refused = (params: object) =>
    assert.rejects(
      routeNativeSession(client, 'owner', Methods.NATIVE_SESSION_CREATE, {
        runner: 'codex',
        cwd: repo,
        workspace: {},
        ...params,
      }),
    );
  await refused({ runner: 'no-such-runner' });
  await refused({ workspace: { branch: 'chat/one' } });
  await refused({ workspace: { base: '--upload-pack=x' } });
  await refused({ workspace: { path: '/tmp' } });
  await refused({ resumeSessionId: 'thread' });
  assert.equal(listed(), before);
});

test('a worktree starts at its base, in the same subfolder, and is a plain entry Git can remove', async (t) => {
  const { repo, git, root } = repository(t);
  mkdirSync(join(repo, 'app'));
  writeFileSync(join(repo, 'app/a.txt'), 'a\n');
  git('add', '.');
  git('commit', '-qm', 'app');
  git('branch', 'older', 'HEAD~1');

  const sub = await createSessionWorktree(root, join(repo, 'app'), { branch: 'sub' }, roomy);
  assert.equal(readFileSync(join(sub.cwd, 'a.txt'), 'utf8'), 'a\n');
  const older = await createSessionWorktree(root, repo, { base: 'older', branch: 'o' }, roomy);
  assert.equal(existsSync(join(older.cwd, 'app')), false);
  // One made from a chat's worktree still names the first folder.
  const nested = await createSessionWorktree(root, sub.cwd, { branch: 'nested' }, roomy);
  const cache = new CwdGitCache();
  assert.equal((await cache.read(nested.cwd))?.source, join(repo, 'app'));
  assert.equal((await cache.read(repo))?.source, undefined);

  // What `farmslot fleet worktrees prune` relies on: a branch entry, removed only while clean.
  assert.match(git('worktree', 'list', '--porcelain'), /branch refs\/heads\/o\n/);
  writeFileSync(join(older.cwd, 'wip.txt'), 'wip\n');
  await assert.rejects(older.discard(), /modified or untracked/);
  assert.ok(existsSync(join(older.cwd, 'wip.txt')));
  rmSync(join(older.cwd, 'wip.txt'));
  await older.discard();
  assert.equal(existsSync(older.cwd), false);
  assert.equal(git('branch', '--list', 'o'), '');
});

test('a start that fails leaves an existing branch, also on a disk that ignores case', async (t) => {
  const { repo, git, root } = repository(t);
  git('branch', 'MyBranch');
  const start = createSessionWorktree(root, repo, { branch: 'mybranch' }, roomy);
  if (existsSync(join(repo, '.git/refs/heads/mybranch')))
    await assert.rejects(start, /Could not create branch mybranch/);
  else await start;
  assert.match(git('branch', '--list', 'MyBranch'), /MyBranch/);
});

test('a folder that is a link out of the repository on the base is refused', async (t) => {
  const { repo, git, root } = repository(t);
  git('checkout', '-qb', 'linked');
  symlinkSync(root, join(repo, 'app'));
  git('add', '.');
  git('commit', '-qm', 'link');
  git('checkout', '-q', 'main');
  mkdirSync(join(repo, 'app'));
  const worktrees = join(root, 'worktrees');
  await assert.rejects(
    createSessionWorktree(worktrees, join(repo, 'app'), { base: 'linked', branch: 'x' }, roomy),
    /app is a link out of the repository/,
  );
  assert.equal(git('branch', '--list', 'x'), '');
  assert.equal(git('worktree', 'list').trim().split('\n').length, 1);
});

test('a remote base is the remote branch even when the clone does not track it', async (t) => {
  const { repo, git, root } = repository(t);
  const clone = join(root, 'clone');
  git('clone', '-q', repo, clone);
  const inClone = gitIn(clone);
  inClone('config', 'remote.origin.fetch', '+refs/heads/other:refs/remotes/origin/other');
  writeFileSync(join(repo, 'README.md'), 'newer\n');
  git('commit', '-qam', 'newer');
  const fresh = await createSessionWorktree(root, clone, { base: 'origin/main' }, roomy);
  assert.equal(readFileSync(join(fresh.cwd, 'README.md'), 'utf8'), 'newer\n');
  assert.equal(inClone('for-each-ref', 'refs/farmslot'), '');
});

test('a remote base is fetched first, and the count and disk limits hold for concurrent starts', async (t) => {
  const { repo, git, root } = repository(t);
  const clone = join(root, 'clone');
  git('clone', '-q', repo, clone);
  writeFileSync(join(repo, 'README.md'), 'newer\n');
  git('commit', '-qam', 'newer');
  const worktrees = join(root, 'worktrees');
  const fresh = await createSessionWorktree(worktrees, clone, { base: 'origin/main' }, roomy);
  assert.equal(readFileSync(join(fresh.cwd, 'README.md'), 'utf8'), 'newer\n');
  await assert.rejects(
    createSessionWorktree(worktrees, clone, { base: 'origin/missing' }, roomy),
    /Could not fetch origin\/missing/,
  );

  const two = { ...roomy, maxCount: 2 };
  const started = await Promise.allSettled(
    [1, 2, 3].map(() => createSessionWorktree(worktrees, clone, {}, two)),
  );
  assert.deepEqual(started.map((entry) => entry.status).sort(), [
    'fulfilled',
    'rejected',
    'rejected',
  ]);
  await assert.rejects(
    createSessionWorktree(worktrees, clone, {}, { maxCount: 20, minFreeBytes: Infinity }),
    /needs .* free/,
  );
  await assert.rejects(createSessionWorktree(worktrees, root, {}, roomy), /Git repository/);
});
