import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  assertBacklogLaunchPlan,
  BACKLOG_SOURCE_KINDS,
  BACKLOG_STATUSES,
  BacklogMethods,
  Events,
  Methods,
} from '../../src/index.js';

test('backlog protocol exports method constants and statuses', () => {
  assert.equal(Methods.BACKLOG_CREATE, 'backlog.create');
  assert.equal(BacklogMethods.enqueue, 'backlog.enqueue');
  assert.equal(BacklogMethods.dequeue, 'backlog.dequeue');
  assert.equal(BacklogMethods.reconcileRun, 'backlog.reconcileRun');
  assert.equal(BacklogMethods.refine, 'backlog.refine');
  assert.equal(BacklogMethods.refinementSessionGet, 'backlog.refinementSession.get');
  assert.equal(Methods.BACKLOG_REFINE, 'backlog.refine');
  assert.equal(Methods.BACKLOG_REFINEMENT_SESSION_GET, 'backlog.refinementSession.get');
  assert.equal(Events.BACKLOG_UPDATED, 'backlog.updated');
  assert.deepEqual(BACKLOG_STATUSES, [
    'candidate',
    'ready',
    'queued',
    'dispatching',
    'running',
    'done',
    'failed',
    'needs-attention',
    'archived',
  ]);
  assert.deepEqual(BACKLOG_SOURCE_KINDS, ['jira', 'github', 'manual']);
});

test('backlog launch plan validates baseline and comparison variants', () => {
  assert.doesNotThrow(() =>
    assertBacklogLaunchPlan({
      id: 'lp_1',
      version: 1,
      candidates: [
        {
          id: 'base',
          role: 'baseline',
          runner: 'claude',
          model: 'opus',
          slotPolicy: { kind: 'exact', slotId: 'slot-a' },
        },
        {
          id: 'sonnet',
          role: 'comparison',
          runner: 'claude',
          model: 'sonnet',
          variant: 'claude-sonnet',
          slotPolicy: { kind: 'pool', allowedSlots: ['slot-b', 'slot-c'] },
        },
      ],
    }),
  );

  assert.throws(
    () =>
      assertBacklogLaunchPlan({
        id: 'lp_bad',
        version: 1,
        candidates: [
          { id: 'base-a', role: 'baseline', slotPolicy: { kind: 'spread' } },
          { id: 'base-b', role: 'baseline', slotPolicy: { kind: 'spread' } },
        ],
      }),
    /exactly one baseline/,
  );

  assert.throws(
    () =>
      assertBacklogLaunchPlan({
        id: 'lp_dup',
        version: 1,
        candidates: [
          { id: 'base', role: 'baseline', slotPolicy: { kind: 'spread' } },
          {
            id: 'a',
            role: 'comparison',
            variant: 'same',
            slotPolicy: { kind: 'spread' },
          },
          {
            id: 'b',
            role: 'comparison',
            variant: 'same',
            slotPolicy: { kind: 'spread' },
          },
        ],
      }),
    /duplicate comparison variant/,
  );
});
