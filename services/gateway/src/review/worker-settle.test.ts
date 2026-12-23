import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import type { AgentContext, Run } from '@farmslot/protocol';

import type { MonitorProgressKind } from '../runners/observability-progress.js';
import { createRun, deleteRun, getRun, updateRun } from '../runs/store.js';

import { isRecoverableReviewStartupError } from './terminal-result.js';
import { settleWorkerBeforeReview } from './worker-settle.js';

const bounds = { pollMs: 2, maxPollMs: 2, timeoutMs: 1_000 };

function reviewingRun(t: TestContext): Run {
  const run = createRun(
    { flowType: 'dev', project: 'worker-settle', ticketOrPr: 'SETTLE-1', slotId: 'settle-slot' },
    { deferBackgroundPersist: true },
  );
  const context = (id: string, role: AgentContext['role']): AgentContext => ({
    id,
    role,
    label: id,
    status: 'working',
    runId: run.id,
    slotId: 'settle-slot',
  });
  updateRun(run.id, {
    status: 'reviewing',
    agentContexts: [
      context('worker', 'primary'),
      context('fixer', 'review-fix'),
      context('reviewer', 'review'),
    ],
  });
  t.after(async () => {
    updateRun(run.id, { status: 'done', completedAt: new Date().toISOString() });
    await deleteRun(run.id);
  });
  return getRun(run.id)!;
}

/** Each context reads its own sequence of states, the last one repeating. */
function reader(states: Record<string, MonitorProgressKind[]>) {
  const reads: string[] = [];
  const read = async (_run: Run, context: AgentContext | undefined) => {
    const id = context?.id ?? 'none';
    reads.push(id);
    const sequence = states[id] ?? ['idle'];
    return { kind: sequence.length > 1 ? sequence.shift()! : sequence[0]! };
  };
  return { reads, read };
}

test('waits for the worker and its fix turn, and never for a reviewer', async (t) => {
  const run = reviewingRun(t);
  const { reads, read } = reader({
    worker: ['making-progress', 'idle'],
    fixer: ['making-progress', 'making-progress', 'idle'],
    reviewer: ['making-progress'],
  });
  await settleWorkerBeforeReview(run.id, { read, bounds });
  assert.equal(reads.filter((id) => id === 'fixer').length, 3);
  assert.ok(!reads.includes('reviewer'));
});

test('an earlier fix turn and a review-only run have nothing to wait for', async (t) => {
  const run = reviewingRun(t);
  const [worker, fixer, reviewer] = run.agentContexts!;
  updateRun(run.id, { agentContexts: [worker!, fixer!, { ...fixer!, id: 'latest-fixer' }] });
  const fixes = reader({ fixer: ['making-progress'] });
  await settleWorkerBeforeReview(run.id, { read: fixes.read, bounds });
  assert.deepEqual(fixes.reads.sort(), ['latest-fixer', 'worker']);
  updateRun(run.id, { flowType: 'review-pr', agentContexts: [reviewer!] });
  const reviews = reader({ reviewer: ['making-progress'] });
  await settleWorkerBeforeReview(run.id, { read: reviews.read, bounds });
  assert.deepEqual(reviews.reads, []);
});

test('an idle or unproven worker starts the review at once', async (t) => {
  const run = reviewingRun(t);
  for (const kind of ['idle', 'unproven', 'awaiting-input'] as const) {
    const { reads, read } = reader({ worker: [kind] });
    await settleWorkerBeforeReview(run.id, { read, bounds });
    assert.equal(reads.filter((id) => id === 'worker').length, 1, kind);
  }
});

test('a worker busy past the bound holds the review for a replay and keeps its session', async (t) => {
  const run = reviewingRun(t);
  const { read } = reader({ worker: ['making-progress'] });
  await assert.rejects(
    settleWorkerBeforeReview(run.id, { read, bounds: { ...bounds, timeoutMs: 20 } }),
    // The engine keeps the slot, worker and warm reviewer for this class of failure.
    (error) => isRecoverableReviewStartupError(error) && /still busy/.test(String(error)),
  );
  assert.deepEqual(getRun(run.id)!.agentContexts, run.agentContexts);
});
