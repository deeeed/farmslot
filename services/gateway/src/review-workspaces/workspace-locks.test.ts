import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { workspaceGitFixture as fixture } from './workspace-git.test-support.js';
import { REVIEW_WORKSPACE_SCRIPT } from './workspace-node.js';

function spawnWorkspaceScript(payload: Record<string, unknown>) {
  const child = spawn(process.execPath, ['-e', REVIEW_WORKSPACE_SCRIPT, JSON.stringify(payload)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, stdout, stderr }));
    },
  );
  return { child, done };
}

test('dangling cache lock, storage lock, next link, and pruned recovery ancestor all recover cleanly', (t) => {
  const f = fixture(t);
  assert.deepEqual(f.execute('allocate'), { state: 'ready' });

  // 1) Dangling cache lock symlink (lock -> deleted operations/<id>).
  const cacheLock = path.join(f.root, 'locks', f.cacheKey);
  const prunedCacheOp = readlinkSync(cacheLock);
  rmSync(prunedCacheOp, { recursive: true, force: true });
  assert.equal(existsSync(prunedCacheOp), false);
  const sibling = { workspaceId: randomUUID(), runId: 'dangling-cache-recovery' };
  assert.deepEqual(f.execute('allocate', sibling), { state: 'ready' });
  const repairedCacheOp = readlinkSync(cacheLock);
  assert.notEqual(repairedCacheOp, prunedCacheOp);
  assert.equal(existsSync(path.join(repairedCacheOp, 'operation.json')), true);

  // 2) Dangling storage lock symlink (locks/storage -> deleted operations/<id>).
  const storageLock = path.join(f.root, 'locks', 'storage');
  const prunedStorageOp = readlinkSync(storageLock);
  rmSync(prunedStorageOp, { recursive: true, force: true });
  assert.deepEqual(f.execute('cleanup', sibling), { state: 'cleaned' });
  assert.notEqual(readlinkSync(storageLock), prunedStorageOp);

  // 3) Dangling next link in lock chain (lock -> op1 -> op1/next -> missingOp).
  const currentOp = readlinkSync(cacheLock);
  const missingNext = path.join(f.root, 'operations', randomUUID());
  symlinkSync(missingNext, path.join(currentOp, 'next'));
  assert.deepEqual(f.execute('cleanup'), { state: 'cleaned' });
  assert.notEqual(readlinkSync(cacheLock), currentOp);

  // 4) Incomplete crashed operation whose previousPath ancestor was pruned.
  const crashedOp = path.join(f.root, 'operations', randomUUID());
  const prunedAncestor = path.join(f.root, 'operations', randomUUID());
  mkdirSync(crashedOp, { recursive: true });
  writeFileSync(
    path.join(crashedOp, 'operation.json'),
    JSON.stringify({
      id: path.basename(crashedOp),
      cacheKey: f.cacheKey,
      identity: f.identity,
      process: { pid: 999999, parent: 1, group: 999999, start: 'Mon Jan  1 00:00:00 2020' },
      previousPath: prunedAncestor,
      action: 'allocate',
      startedAt: new Date().toISOString(),
    }),
  );
  unlinkSync(cacheLock);
  symlinkSync(crashedOp, cacheLock);
  const third = { workspaceId: randomUUID(), runId: 'pruned-ancestor-recovery' };
  assert.deepEqual(f.execute('allocate', third), { state: 'ready' });
  assert.equal(existsSync(path.join(crashedOp, 'recovered.json')), true);
});

test('concurrent allocators serialize safely when recovering the same dangling lock symlink', async (t) => {
  const f = fixture(t);
  assert.deepEqual(f.execute('allocate'), { state: 'ready' });

  const cacheLock = path.join(f.root, 'locks', f.cacheKey);
  const prunedTarget = readlinkSync(cacheLock);
  rmSync(prunedTarget, { recursive: true, force: true });

  const firstId = { workspaceId: randomUUID(), runId: 'concurrent-a' };
  const secondId = { workspaceId: randomUUID(), runId: 'concurrent-b' };

  const first = spawnWorkspaceScript({
    root: f.root,
    identity: { ...f.identity, ...firstId },
    action: 'allocate',
  });
  const second = spawnWorkspaceScript({
    root: f.root,
    identity: { ...f.identity, ...secondId },
    action: 'allocate',
  });
  t.after(() => {
    for (const proc of [first.child, second.child]) {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
    }
  });

  const [r1, r2] = await Promise.all([first.done, second.done]);
  // At least one wins immediately; the other either succeeds sequentially or receives pending.
  const results = [r1, r2];
  for (const res of results) {
    assert.doesNotMatch(res.stderr + res.stdout, /Invalid allocator owner/);
    if (res.code !== 0) {
      assert.match(res.stdout, /REVIEW_WORKSPACE_OPERATION_PENDING/);
    }
  }
  assert.ok(
    results.some((res) => res.code === 0),
    'at least one concurrent allocator must succeed',
  );
  // Any contender that saw pending succeeds cleanly on retry.
  if (r1.code !== 0) assert.deepEqual(f.execute('allocate', firstId), { state: 'ready' });
  if (r2.code !== 0) assert.deepEqual(f.execute('allocate', secondId), { state: 'ready' });
  assert.equal(existsSync(path.join(f.root, 'runs', firstId.workspaceId, 'source')), true);
  assert.equal(existsSync(path.join(f.root, 'runs', secondId.workspaceId, 'source')), true);
});

test('dangling lock held by a live process still blocks claim while corrupt existing dirs fail closed', async (t) => {
  const f = fixture(t);
  assert.deepEqual(f.execute('allocate'), { state: 'ready' });
  const cacheLock = path.join(f.root, 'locks', f.cacheKey);
  const missingId = randomUUID();
  const missingTarget = path.join(f.root, 'operations', missingId);
  unlinkSync(cacheLock);
  symlinkSync(missingTarget, cacheLock);

  // A live process referencing the dangling operation UUID must still block claim().
  const holder = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', missingId], {
    stdio: 'ignore',
  });
  await once(holder, 'spawn');
  try {
    assert.throws(() => f.execute('cleanup'), /REVIEW_WORKSPACE_OPERATION_PENDING/);
  } finally {
    const exited = once(holder, 'exit');
    holder.kill('SIGTERM');
    await exited;
  }
  // Once the live process exits, dangling-lock recovery proceeds cleanly.
  assert.deepEqual(f.execute('cleanup'), { state: 'cleaned' });

  // Existing empty directory without operation.json must still fail closed.
  const emptyExisting = path.join(f.root, 'operations', randomUUID());
  mkdirSync(emptyExisting, { recursive: true });
  unlinkSync(cacheLock);
  symlinkSync(emptyExisting, cacheLock);
  assert.throws(
    () => f.execute('allocate', { workspaceId: randomUUID(), runId: 'corrupt-empty' }),
    /Invalid allocator owner/,
  );

  // Existing directory with mismatched cacheKey must still fail closed.
  writeFileSync(
    path.join(emptyExisting, 'operation.json'),
    JSON.stringify({ id: path.basename(emptyExisting), cacheKey: 'other-cache-key' }),
  );
  assert.throws(
    () => f.execute('allocate', { workspaceId: randomUUID(), runId: 'corrupt-key' }),
    /Invalid allocator owner/,
  );
});

test('operation pruning protects active lock targets and recovery chains while pruning old completed ops', (t) => {
  const f = fixture(t);
  assert.deepEqual(f.execute('allocate'), { state: 'ready' });
  assert.deepEqual(f.execute('cleanup'), { state: 'cleaned' });

  const cacheLock = path.join(f.root, 'locks', f.cacheKey);
  const activeCacheOpId = path.basename(readlinkSync(cacheLock));

  // Create an old unreferenced completed op (must be pruned).
  const unreferencedCompletedId = randomUUID();
  const unreferencedCompleted = path.join(f.root, 'operations', unreferencedCompletedId);
  mkdirSync(unreferencedCompleted, { recursive: true });
  writeFileSync(
    path.join(unreferencedCompleted, 'operation.json'),
    JSON.stringify({ id: unreferencedCompletedId, cacheKey: f.cacheKey }),
  );
  writeFileSync(
    path.join(unreferencedCompleted, 'state.json'),
    JSON.stringify({ state: 'complete' }),
  );

  // Create an old unreferenced incomplete op (must NOT be pruned).
  const unreferencedIncompleteId = randomUUID();
  const unreferencedIncomplete = path.join(f.root, 'operations', unreferencedIncompleteId);
  mkdirSync(unreferencedIncomplete, { recursive: true });
  writeFileSync(
    path.join(unreferencedIncomplete, 'operation.json'),
    JSON.stringify({ id: unreferencedIncompleteId, cacheKey: f.cacheKey }),
  );

  // Create an incomplete lock-referenced op pointing to a completed recovery ancestor (both protected).
  const chainAncestorId = randomUUID();
  const chainAncestor = path.join(f.root, 'operations', chainAncestorId);
  mkdirSync(chainAncestor, { recursive: true });
  writeFileSync(
    path.join(chainAncestor, 'operation.json'),
    JSON.stringify({ id: chainAncestorId, cacheKey: 'other-lock' }),
  );
  writeFileSync(path.join(chainAncestor, 'state.json'), JSON.stringify({ state: 'complete' }));
  const chainHeadId = randomUUID();
  const chainHead = path.join(f.root, 'operations', chainHeadId);
  mkdirSync(chainHead, { recursive: true });
  writeFileSync(
    path.join(chainHead, 'operation.json'),
    JSON.stringify({ id: chainHeadId, cacheKey: 'other-lock', previousPath: chainAncestor }),
  );
  symlinkSync(chainHead, path.join(f.root, 'locks', 'other-lock'));

  const result = JSON.parse(
    execFileSync(
      process.execPath,
      [
        '-e',
        REVIEW_WORKSPACE_SCRIPT,
        JSON.stringify({ root: f.root, action: 'prune-operations', operationMaxAgeMs: 0 }),
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ),
  ) as { state: string; pruned: string[] };

  assert.equal(result.state, 'pruned');
  assert.ok(result.pruned.includes(unreferencedCompletedId));
  assert.equal(existsSync(unreferencedCompleted), false);
  // Active cache lock target, storage lock target, incomplete op, and recovery ancestor all survive.
  assert.equal(existsSync(path.join(f.root, 'operations', activeCacheOpId)), true);
  assert.equal(existsSync(readlinkSync(path.join(f.root, 'locks', 'storage'))), true);
  assert.equal(existsSync(unreferencedIncomplete), true);
  assert.equal(existsSync(chainHead), true);
  assert.equal(existsSync(chainAncestor), true);
  // Subsequent allocation works cleanly because active lock targets were never pruned.
  assert.deepEqual(
    f.execute('allocate', { workspaceId: randomUUID(), runId: 'post-prune-alloc' }),
    { state: 'ready' },
  );
});

test('non-purge cleanup handles failed-before-create absent workspace while keeping wrong-root and unverified-dir guards', (t) => {
  const f = fixture(t);
  // Seed the owned repository cache marker and bare repo with a sibling run.
  const seed = { workspaceId: randomUUID(), runId: 'seed-run' };
  assert.deepEqual(f.execute('allocate', seed), { state: 'ready' });

  // Failed-before-create workspace (runs/<id> was never created).
  assert.equal(existsSync(f.workspace), false);
  assert.deepEqual(f.execute('cleanup'), { state: 'cleaned' });
  assert.equal(existsSync(f.workspace), false);
  // Idempotent on repeat cleanup.
  assert.deepEqual(f.execute('cleanup'), { state: 'cleaned' });
  assert.equal(existsSync(f.workspace), false);

  // Wrong root (missing repositories/<cacheKey>.json) must still fail closed.
  const wrongRoot = path.join(f.directory, 'wrong-root');
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [
          '-e',
          REVIEW_WORKSPACE_SCRIPT,
          JSON.stringify({ root: wrongRoot, identity: f.identity, action: 'cleanup' }),
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ),
    /Missing workspace ownership marker/,
  );

  // Existing empty workspace directory without identity.json must still fail closed.
  mkdirSync(f.workspace, { recursive: true });
  assert.throws(() => f.execute('cleanup'), /Missing workspace ownership marker/);
  assert.equal(existsSync(f.workspace), true);

  // Existing non-empty workspace directory without identity.json must still fail closed.
  const unexpected = path.join(f.workspace, 'unexpected.txt');
  writeFileSync(unexpected, 'preserve me\n');
  assert.throws(() => f.execute('cleanup'), /Workspace directory has no ownership marker/);
  assert.equal(readFileSync(unexpected, 'utf8'), 'preserve me\n');

  // Existing workspace with valid identity.json, no allocation.json, and a source dir fails closed.
  rmSync(unexpected);
  writeFileSync(path.join(f.workspace, 'identity.json'), JSON.stringify(f.identity));
  mkdirSync(path.join(f.workspace, 'source'), { recursive: true });
  assert.throws(() => f.execute('cleanup'), /Workspace allocation has no durable receipt/);

  // Without source dir (crash between identity.json and allocation.json), cleanup succeeds cleanly.
  rmSync(path.join(f.workspace, 'source'), { recursive: true });
  assert.deepEqual(f.execute('cleanup'), { state: 'cleaned' });

  // Cleanup on an absent previously-allocated workspace prunes its stale bare-cache worktree entry.
  const worktreesDir = path.join(f.cache, 'worktrees');
  assert.ok(readdirSync(worktreesDir).length > 0);
  rmSync(path.join(f.root, 'runs', seed.workspaceId), { recursive: true, force: true });
  assert.deepEqual(f.execute('cleanup', seed), { state: 'cleaned' });
  assert.equal(existsSync(worktreesDir) ? readdirSync(worktreesDir).length : 0, 0);
});
