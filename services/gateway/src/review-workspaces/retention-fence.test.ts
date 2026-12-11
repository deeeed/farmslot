import assert from 'node:assert/strict';
import test from 'node:test';

import type { Run } from '@farmslot/protocol';

import {
  assertReviewWorkspaceAdmissionOpen,
  noteReviewWorkspaceRetirement,
  reclaimReviewWorkspaceStorage,
  useReviewWorkspaceStorage,
} from './storage-use.js';
test('expiry blocks new admission publication while allowing its owned cleanup operations', async () => {
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((r) => (entered = r)),
    held = new Promise<void>((r) => (release = r));
  const cleanup = reclaimReviewWorkspaceStorage(async () => {
    await useReviewWorkspaceStorage(async () => {
      entered();
      await held;
    });
    return ['/owned/expired'];
  });
  await ready;
  assert.throws(() => assertReviewWorkspaceAdmissionOpen(), /cleanup is running/);
  let admitted = false;
  const admission = useReviewWorkspaceStorage(async () => {
    assertReviewWorkspaceAdmissionOpen();
    admitted = true;
  });
  await Promise.resolve();
  assert.equal(admitted, false);
  release();
  assert.deepEqual(await cleanup, ['/owned/expired']);
  await admission;
  assert.equal(admitted, true);
});

test('a persisted retirement keeps its PR fenced after the in-memory sweep ends', () => {
  const run: Pick<Run, 'id' | 'ticketOrPr' | 'reviewWorkspace'> = {
    id: 'retiring-run',
    ticketOrPr: 'example/app#42',
    reviewWorkspace: {
      workspaceId: 'workspace',
      machine: 'node',
      executionNodeId: 'node',
      checkoutPath: '/owned/source',
      taskPath: '/owned/task',
      artifactPath: '/owned/task/artifacts',
      retirement: {
        id: 'retirement',
        startedAt: '2026-11-06T00:00:00Z',
        pr: { host: 'github.com', repo: 'example/app', number: 42 },
      },
    },
  };
  noteReviewWorkspaceRetirement(run);
  try {
    assert.throws(
      () => assertReviewWorkspaceAdmissionOpen({ ticketOrPr: 'Example/App#42' }),
      /cleanup is running/,
    );
    assert.doesNotThrow(() =>
      assertReviewWorkspaceAdmissionOpen({ ticketOrPr: 'example/other#42' }),
    );
  } finally {
    noteReviewWorkspaceRetirement(
      {
        ...run,
        reviewWorkspace: { ...run.reviewWorkspace!, cleanedAt: '2026-11-06T00:01:00Z' },
      },
      true,
    );
  }
  assert.doesNotThrow(() => assertReviewWorkspaceAdmissionOpen({ ticketOrPr: 'example/app#42' }));
});

test('in-memory cleanedAt cannot release a retirement before its closeout is durable', () => {
  const run: Pick<Run, 'id' | 'ticketOrPr' | 'reviewWorkspace'> = {
    id: 'closing-checkpoint',
    ticketOrPr: 'example/app#43',
    reviewWorkspace: {
      workspaceId: 'workspace',
      machine: 'node',
      executionNodeId: 'node',
      checkoutPath: '/owned/source',
      taskPath: '/owned/task',
      artifactPath: '/owned/task/artifacts',
      retirement: {
        id: 'retirement',
        startedAt: '2026-11-06T00:00:00Z',
        pr: { host: 'github.com', repo: 'example/app', number: 43 },
      },
    },
  };
  noteReviewWorkspaceRetirement(run);
  const closed = {
    ...run,
    reviewWorkspace: { ...run.reviewWorkspace!, cleanedAt: '2026-11-06T00:01:00Z' },
  };
  try {
    noteReviewWorkspaceRetirement(closed);
    assert.throws(
      () => assertReviewWorkspaceAdmissionOpen({ ticketOrPr: run.ticketOrPr }),
      /cleanup is running/,
    );
    noteReviewWorkspaceRetirement(closed, true);
    assert.doesNotThrow(() => assertReviewWorkspaceAdmissionOpen({ ticketOrPr: run.ticketOrPr }));
  } finally {
    noteReviewWorkspaceRetirement(closed, true);
  }
});

test('a bounded storage wait gives up during a long reclamation without starting its operation', async () => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const reclaim = reclaimReviewWorkspaceStorage(async () => {
    await held;
    return [];
  });
  let started = false;
  await assert.rejects(
    useReviewWorkspaceStorage(async () => {
      started = true;
    }, 20),
    (error: Error & { code?: string }) =>
      error.code === 'STORAGE_RECLAMATION_PENDING' && /nothing was created/.test(error.message),
  );
  assert.equal(started, false);
  release();
  await reclaim;
  await useReviewWorkspaceStorage(async () => {
    started = true;
  }, 20);
  assert.equal(started, true);
});

test('an unbounded storage wait schedules no timeout and outlasts the reclamation', async (t) => {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const reclaim = reclaimReviewWorkspaceStorage(async () => {
    await held;
    return [];
  });
  t.after(async () => {
    release();
    await reclaim;
  });
  const timer = t.mock.method(globalThis, 'setTimeout');
  let outcome: 'waiting' | 'started' | unknown = 'waiting';
  const admission = useReviewWorkspaceStorage(async () => {
    outcome = 'started';
  }).catch((error: unknown) => (outcome = error));
  await new Promise((r) => setImmediate(r));
  assert.equal(timer.mock.callCount(), 0, 'an unbounded wait arms no timer');
  timer.mock.restore();
  assert.equal(outcome, 'waiting');
  release();
  await reclaim;
  await admission;
  assert.equal(outcome, 'started');
});
