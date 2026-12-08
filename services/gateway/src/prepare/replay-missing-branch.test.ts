import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ExecResult } from '@farmslot/protocol';

import { makeVars } from '../runners/test-fixtures.js';

import { createMissingReplayBranch } from './replay-missing-branch.js';

function ok(stdout = ''): ExecResult {
  return { stdout, stderr: '', exitCode: 0 };
}

test('restores origin/<branch> through guarded mutateGit when remote branch exists and startRef allows it', async () => {
  const ops: string[] = [];
  const mutated: Array<{ op: string; targetTrees?: string[] }> = [];
  const steps: string[] = [];
  const vars = makeVars({ slotId: 'replay-slot-1', remoteRepo: '/tmp/repo' });

  const result = await createMissingReplayBranch({
    vars,
    branch: 'feat/task-1',
    defaultBranch: 'main',
    forbidRemoteBranch: false,
    execGit: async (op) => {
      ops.push(op);
      return ok();
    },
    mutateGit: async (op, _command, targetTrees) => {
      ops.push(op);
      mutated.push({ op, targetTrees });
      return ok();
    },
    noteGitMaintenance: () => {},
    resolveRequestedStartRef: async () => {
      throw new Error('must not resolve startRef when restoring origin branch');
    },
    resolveStackBase: async () => {
      throw new Error('must not resolve stackBase when restoring origin branch');
    },
    getResolvedBase: () => 'origin/main',
    step: (_phase, detail) => steps.push(detail),
  });

  assert.deepEqual(result, { replayBranchOnOrigin: true });
  assert.deepEqual(ops, [
    'probe-missing-replay-remote-branch',
    'fetch-missing-replay-remote-branch',
    'checkout-missing-replay-remote-branch',
  ]);
  assert.deepEqual(mutated, [
    { op: 'checkout-missing-replay-remote-branch', targetTrees: ['origin/feat/task-1'] },
  ]);
  assert.match(steps[0] ?? '', /Restored feat\/task-1 from origin\/feat\/task-1/);
});

test('checks out the frozen start ref commit instead of origin/<branch> when useFrozenStartRef is true', async () => {
  const ops: string[] = [];
  const mutated: Array<{ op: string; command: string; targetTrees?: string[] }> = [];
  let startRefResolved = false;
  const vars = makeVars({ slotId: 'replay-slot-qa', remoteRepo: '/tmp/repo' });

  const result = await createMissingReplayBranch({
    vars,
    branch: 'feat/pr-42',
    defaultBranch: 'main',
    forbidRemoteBranch: false,
    useFrozenStartRef: true,
    execGit: async (op) => {
      ops.push(op);
      return ok();
    },
    mutateGit: async (op, command, targetTrees) => {
      ops.push(op);
      mutated.push({ op, command, targetTrees });
      return ok();
    },
    noteGitMaintenance: () => {},
    resolveRequestedStartRef: async () => {
      startRefResolved = true;
    },
    resolveStackBase: async () => {
      throw new Error('must not resolve stackBase for frozen QA remote restore');
    },
    getResolvedBase: () => 'frozen1234567890',
    step: () => {},
  });

  assert.deepEqual(result, { replayBranchOnOrigin: true });
  assert.equal(startRefResolved, true);
  assert.deepEqual(ops, [
    'probe-missing-replay-remote-branch',
    'fetch-missing-replay-remote-branch',
    'checkout-missing-replay-remote-branch',
  ]);
  assert.equal(mutated.length, 1);
  assert.deepEqual(mutated[0]?.targetTrees, ['frozen1234567890']);
  assert.match(mutated[0]?.command ?? '', /checkout -b 'feat\/pr-42' 'frozen1234567890'/);
});

test('refuses to reuse a published remote branch when forbidRemoteBranch is true', async () => {
  const ops: string[] = [];
  const vars = makeVars({ slotId: 'replay-slot-2', remoteRepo: '/tmp/repo' });

  await assert.rejects(
    () =>
      createMissingReplayBranch({
        vars,
        branch: 'feat/task-2',
        defaultBranch: 'main',
        forbidRemoteBranch: true,
        execGit: async (op) => {
          ops.push(op);
          return ok();
        },
        mutateGit: async (op) => {
          ops.push(op);
          return ok();
        },
        noteGitMaintenance: () => {},
        resolveRequestedStartRef: async () => {},
        resolveStackBase: async () => {},
        getResolvedBase: () => 'deadbeef',
        step: () => {},
      }),
    /requested start ref cannot reuse published remote branch feat\/task-2 on origin/,
  );

  assert.deepEqual(ops, ['probe-missing-replay-remote-branch']);
});

test('fails closed when ls-remote probe fails with a transport error', async () => {
  const ops: string[] = [];
  const vars = makeVars({ slotId: 'replay-slot-3', remoteRepo: '/tmp/repo' });

  await assert.rejects(
    () =>
      createMissingReplayBranch({
        vars,
        branch: 'feat/task-3',
        defaultBranch: 'main',
        execGit: async (op) => {
          ops.push(op);
          return {
            stdout: '',
            stderr: 'fatal: could not read from remote repository',
            exitCode: 128,
          };
        },
        mutateGit: async (op) => {
          ops.push(op);
          return ok();
        },
        noteGitMaintenance: () => {},
        resolveRequestedStartRef: async () => {},
        resolveStackBase: async () => {},
        getResolvedBase: () => 'origin/main',
        step: () => {},
      }),
    /could not verify whether origin has feat\/task-3/,
  );

  assert.deepEqual(ops, ['probe-missing-replay-remote-branch']);
});

test('creates a fresh branch through guarded mutateGit when remote probe returns exit 2 (absent)', async () => {
  const ops: string[] = [];
  const mutated: Array<{ op: string; command: string; targetTrees?: string[] }> = [];
  let startRefResolved = false;
  let stackBaseResolved = false;
  const vars = makeVars({ slotId: 'replay-slot-4', remoteRepo: '/tmp/repo' });

  const result = await createMissingReplayBranch({
    vars,
    branch: 'feat/task-4',
    defaultBranch: 'main',
    forbidRemoteBranch: true,
    execGit: async (op) => {
      ops.push(op);
      if (op === 'probe-missing-replay-remote-branch') {
        return { stdout: '', stderr: '', exitCode: 2 };
      }
      return ok();
    },
    mutateGit: async (op, command, targetTrees) => {
      ops.push(op);
      mutated.push({ op, command, targetTrees });
      return ok();
    },
    noteGitMaintenance: () => {},
    resolveRequestedStartRef: async () => {
      startRefResolved = true;
    },
    resolveStackBase: async () => {
      stackBaseResolved = true;
    },
    getResolvedBase: () => 'abc1234',
    step: () => {},
  });

  assert.deepEqual(result, { replayBranchOnOrigin: false });
  assert.equal(startRefResolved, true);
  assert.equal(stackBaseResolved, true);
  assert.deepEqual(ops, [
    'probe-missing-replay-remote-branch',
    'fetch-replay-default',
    'create-replay-branch',
  ]);
  assert.equal(mutated.length, 1);
  assert.deepEqual(mutated[0]?.targetTrees, ['abc1234']);
  assert.match(mutated[0]?.command ?? '', /checkout -b 'feat\/task-4' 'abc1234'/);
});
