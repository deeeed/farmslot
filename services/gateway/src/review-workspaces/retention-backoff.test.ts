import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

import type { Run } from '@farmslot/protocol';

import { makeRun } from '../methods/run/test-fixtures.js';

import { hasReviewWorkspaceRetirements, noteReviewWorkspaceRetirement } from './storage-use.js';

const runs = new Map<string, Run>();
let failRunIds = new Set<string>();
let connectedNodes = new Set<string>();
const purgeAttempts: string[] = [];
let archivedScans = 0;

mock.module('../runs/store.js', {
  namedExports: {
    getAllRuns: () => [...runs.values()],
    getAllRunsWithArchived: async () => {
      archivedScans++;
      return [...runs.values()];
    },
    getRun: (id: string) => runs.get(id),
    updateRun: (id: string, patch: Partial<Run>) => {
      const current = runs.get(id)!;
      Object.assign(current, patch);
      noteReviewWorkspaceRetirement(current);
      return current;
    },
    persistRunNow: async () => {},
  },
});
mock.module('../backlog/dispatch-queue.js', { namedExports: { getQueueSnapshot: () => [] } });
mock.module('../fleet/machine-registry.js', {
  namedExports: {
    getNode: (nodeId: string) => (connectedNodes.has(nodeId) ? { machine: nodeId } : undefined),
  },
});
mock.module('../methods/pr-rules.js', { namedExports: { reviewWorkspacePendingPRs: () => [] } });
mock.module('../runners/native/review-workspace.js', {
  namedExports: { cancelReviewWorkspaceWorker: async () => {} },
});
mock.module('../runners/review-tmux.js', {
  namedExports: { reviewTmuxOperation: async () => ({ stopped: true }) },
});
mock.module('../runners/registry.js', { namedExports: { getRunnerDefinition: () => ({}) } });
mock.module('./workspace.js', {
  namedExports: {
    purgeReviewWorkspace: async (runId: string) => {
      purgeAttempts.push(runId);
      if (failRunIds.has(runId)) {
        throw new Error(`Workspace directory has no ownership marker: /owned/runs/${runId}`);
      }
    },
  },
});

const {
  cleanupExpiredReviewWorkspaces,
  resetReviewWorkspaceRetentionState,
  REVIEW_WORKSPACE_CLEANUP_BACKOFF_MS,
} = await import('./retention.js');

function expiredRun(id: string, prNumber: number): Run {
  return {
    ...makeRun({ id, status: 'done', ticketOrPr: `example/app#${prNumber}` }),
    transport: 'tmux',
    nativeOwnerPrincipalId: 'owner',
    reviewWorkspace: {
      workspaceId: `ws-${id}`,
      machine: 'local',
      executionNodeId: 'local',
      checkoutPath: `/owned/runs/ws-${id}/source`,
      taskPath: `/owned/runs/ws-${id}/task`,
      artifactPath: `/owned/runs/ws-${id}/task/artifacts`,
      retainedAt: '2026-11-01T00:00:00Z',
      retainedUntil: '2026-11-03T00:00:00Z',
    },
  };
}

function clearRetirements(): void {
  for (const run of runs.values()) {
    if (run.reviewWorkspace) {
      noteReviewWorkspaceRetirement(
        {
          ...run,
          reviewWorkspace: { ...run.reviewWorkspace, cleanedAt: '2026-11-10T00:00:00Z' },
        },
        true,
      );
    }
  }
}

beforeEach(() => {
  clearRetirements();
  runs.clear();
  failRunIds = new Set();
  connectedNodes = new Set();
  purgeAttempts.length = 0;
  archivedScans = 0;
  resetReviewWorkspaceRetentionState();
});

test('failing review-workspace retirement backs off (5m -> 15m -> 60m) instead of spinning every 2.5s', async (t) => {
  t.after(clearRetirements);
  const broken = expiredRun('corrupt-review', 101);
  runs.set(broken.id, broken);
  failRunIds.add(broken.id);

  let now = Date.parse('2026-11-06T00:00:00Z');
  assert.deepEqual(await cleanupExpiredReviewWorkspaces(now), []);
  assert.equal(purgeAttempts.length, 1);
  assert.equal(hasReviewWorkspaceRetirements(), true);

  // Simulate 20 maintenance ticks (every 2.5s) right after the first failure: zero retries!
  for (let tick = 1; tick <= 20; tick++) {
    assert.deepEqual(await cleanupExpiredReviewWorkspaces(now + tick * 2_500), []);
  }
  assert.equal(
    purgeAttempts.length,
    1,
    'must not spin on 2.5s ticks while retirement is backed off',
  );

  // Just before 5 min: still backed off.
  assert.deepEqual(
    await cleanupExpiredReviewWorkspaces(now + REVIEW_WORKSPACE_CLEANUP_BACKOFF_MS[0] - 1),
    [],
  );
  assert.equal(purgeAttempts.length, 1);

  // At 5 min: second attempt runs and backs off to 15 min.
  now += REVIEW_WORKSPACE_CLEANUP_BACKOFF_MS[0];
  assert.deepEqual(await cleanupExpiredReviewWorkspaces(now), []);
  assert.equal(purgeAttempts.length, 2);

  // At +5 min and +10 min after second failure: normal sweep runs, but broken run stays backed off.
  assert.deepEqual(await cleanupExpiredReviewWorkspaces(now + 5 * 60_000), []);
  assert.deepEqual(await cleanupExpiredReviewWorkspaces(now + 10 * 60_000), []);
  assert.equal(purgeAttempts.length, 2);

  // At +15 min: third attempt runs and backs off to 60 min max.
  now += REVIEW_WORKSPACE_CLEANUP_BACKOFF_MS[1];
  assert.deepEqual(await cleanupExpiredReviewWorkspaces(now), []);
  assert.equal(purgeAttempts.length, 3);

  // At +59 min: still backed off.
  assert.deepEqual(
    await cleanupExpiredReviewWorkspaces(now + REVIEW_WORKSPACE_CLEANUP_BACKOFF_MS[2] - 1),
    [],
  );
  assert.equal(purgeAttempts.length, 3);

  // At +60 min: once the underlying fault clears, cleanup succeeds and clears retirement.
  failRunIds.delete(broken.id);
  now += REVIEW_WORKSPACE_CLEANUP_BACKOFF_MS[2];
  assert.deepEqual(await cleanupExpiredReviewWorkspaces(now), [
    '/owned/runs/ws-corrupt-review/source',
  ]);
  assert.equal(purgeAttempts.length, 4);
  assert.equal(hasReviewWorkspaceRetirements(), false);
});

test('a backed-off failing workspace does not block other expired workspaces on the next sweep', async (t) => {
  t.after(clearRetirements);
  const broken = expiredRun('broken-review', 201);
  runs.set(broken.id, broken);
  failRunIds.add(broken.id);

  let now = Date.parse('2026-11-06T00:00:00Z');
  await cleanupExpiredReviewWorkspaces(now);
  now += REVIEW_WORKSPACE_CLEANUP_BACKOFF_MS[0];
  await cleanupExpiredReviewWorkspaces(now);
  assert.deepEqual(purgeAttempts, ['broken-review', 'broken-review']);

  // Now broken-review is backed off for 15 min, while healthy-review expires before the 5 min sweep.
  const healthy = expiredRun('healthy-review', 202);
  runs.set(healthy.id, healthy);

  now += 5 * 60_000;
  assert.deepEqual(await cleanupExpiredReviewWorkspaces(now), [
    '/owned/runs/ws-healthy-review/source',
  ]);
  assert.deepEqual(purgeAttempts, ['broken-review', 'broken-review', 'healthy-review']);
});

test('a pending retirement on an offline remote node does not spin on 2.5s ticks and resumes on reconnect', async (t) => {
  t.after(clearRetirements);
  const remote = expiredRun('remote-review', 301);
  remote.reviewWorkspace = {
    ...remote.reviewWorkspace!,
    machine: 'remote-node',
    executionNodeId: 'remote-node',
    retirement: {
      id: 'ret-remote',
      startedAt: '2026-11-05T00:00:00Z',
      pr: { host: 'github.com', repo: 'example/app', number: 301 },
    },
  };
  runs.set(remote.id, remote);
  noteReviewWorkspaceRetirement(remote);

  const now = Date.parse('2026-11-06T00:00:00Z');
  // Initial sweep sees node offline and sets nextSweep = now + 5m.
  assert.deepEqual(await cleanupExpiredReviewWorkspaces(now), []);
  assert.equal(archivedScans, 1);
  assert.equal(purgeAttempts.length, 0);

  // Subsequent 2.5s ticks while node is offline must return immediately without scanning history.
  for (let tick = 1; tick <= 10; tick++) {
    assert.deepEqual(await cleanupExpiredReviewWorkspaces(now + tick * 2_500), []);
  }
  assert.equal(archivedScans, 1);
  assert.equal(purgeAttempts.length, 0);

  // Once the node reconnects, the pending retirement becomes due and completes cleanly.
  connectedNodes.add('remote-node');
  assert.deepEqual(await cleanupExpiredReviewWorkspaces(now + 30_000), [
    '/owned/runs/ws-remote-review/source',
  ]);
  assert.deepEqual(purgeAttempts, ['remote-review']);
});
