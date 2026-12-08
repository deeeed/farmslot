import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { workspaceGitFixture as fixture } from './workspace-git.test-support.js';
import { REVIEW_WORKSPACE_SCRIPT } from './workspace-node.js';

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
