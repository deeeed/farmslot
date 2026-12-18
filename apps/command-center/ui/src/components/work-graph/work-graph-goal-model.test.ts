import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { WorkGraphExecutionPolicy } from '@farmslot/protocol';
import { WORK_GRAPH_GOAL_ACTIVATION_PHRASE, workGraphGoalPolicyDigest } from '@farmslot/protocol';

import {
  canActivateWorkGraphGoal,
  parseWorkGraphGoalForm,
  workGraphGoalActivationDigest,
  workGraphGoalFormFromPolicy,
  workGraphGoalStatusView,
} from './work-graph-goal-model.js';

const draft: WorkGraphExecutionPolicy = {
  maxConcurrentSlots: 2,
  waitPolicy: 'free-slot',
  onFailure: 'isolate',
  maxSpendUsd: 25,
  state: 'draft',
  updatedAt: '2026-12-18T10:00:00.000Z',
};

test('goal form round-trips policy caps and clears empty caps to null', () => {
  const form = workGraphGoalFormFromPolicy(draft);
  assert.equal(form.maxConcurrentSlots, '2');
  assert.equal(form.maxDurationMin, '');
  const parsed = parseWorkGraphGoalForm('g1', form);
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.params, {
    graphId: 'g1',
    maxConcurrentSlots: 2,
    onFailure: 'isolate',
    graduateToLongTermPrMonitor: false,
    maxSpendUsd: 25,
    maxDurationMin: null,
  });
});

test('goal form rejects what the shared caps parser rejects', () => {
  const parsed = parseWorkGraphGoalForm('g1', {
    ...workGraphGoalFormFromPolicy(draft),
    maxConcurrentSlots: '0',
  });
  assert.equal(parsed.ok, false);
  const fractional = parseWorkGraphGoalForm('g1', {
    ...workGraphGoalFormFromPolicy(draft),
    maxDurationMin: '1.5',
  });
  assert.equal(fractional.ok, false);
});

test('status view reports usage against caps and the dispatch hold', () => {
  const view = workGraphGoalStatusView({
    ...draft,
    state: 'active',
    usage: { inFlightSlots: 2, spentUsd: 3.5, elapsedMin: 12.9, observedAt: draft.updatedAt },
  });
  assert.equal(view.slots, '2/2 slots');
  assert.equal(view.spend, '$3.50 / $25.00');
  assert.equal(view.duration, '12 min (no cap)');
  assert.match(view.hold ?? '', /waiting for a free slot/);
});

test('activation needs a draft or paused goal and the exact phrase', () => {
  assert.equal(canActivateWorkGraphGoal(draft, 'activate'), false);
  assert.equal(canActivateWorkGraphGoal(draft, ` ${WORK_GRAPH_GOAL_ACTIVATION_PHRASE} `), true);
  assert.equal(
    canActivateWorkGraphGoal({ ...draft, state: 'active' }, WORK_GRAPH_GOAL_ACTIVATION_PHRASE),
    false,
  );
  assert.equal(canActivateWorkGraphGoal(undefined, WORK_GRAPH_GOAL_ACTIVATION_PHRASE), false);
});

test('activation digest prefers the configure result, else the stored caps', () => {
  assert.equal(workGraphGoalActivationDigest(draft, 'goal-x'), 'goal-x');
  assert.equal(workGraphGoalActivationDigest(draft), workGraphGoalPolicyDigest(draft));
});
