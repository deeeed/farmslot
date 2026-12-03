import assert from 'node:assert/strict';
import test from 'node:test';

import {
  RETROSPECTIVE_ACTION_IDS,
  RETROSPECTIVE_BATCH_EXTRACTED_ACTION,
  type RunDecision,
} from '../../src/contracts/runs.js';
import {
  buildRunDecisionActionRequest,
  buildRunResolveDecisionParams,
} from '../../src/runs/decision-resolution.js';
import { isAllowedRunDecisionAction } from '../../src/runs/interactive-handoff.js';
import {
  isRetrospectiveActionId,
  retrospectiveResolvedActionPresentation,
} from '../../src/runs/retrospective.js';

function retrospectiveDecision(
  overrides: Partial<Pick<RunDecision, 'type' | 'actions' | 'description' | 'context'>> = {},
): Pick<RunDecision, 'type' | 'actions' | 'description' | 'context'> {
  return {
    type: 'retrospective',
    description: 'Completed run retrospective.',
    actions: [
      { id: 'accept', label: 'Accept for Learning', style: 'primary' },
      { id: 'rework', label: 'Reject Learning', style: 'secondary' },
      { id: 'dismiss', label: 'Dismiss', style: 'secondary' },
    ],
    ...overrides,
  };
}

test('batch-extracted is an allowed retrospective action even when omitted from persisted actions', () => {
  const decision = retrospectiveDecision();
  assert.equal(isRetrospectiveActionId(RETROSPECTIVE_BATCH_EXTRACTED_ACTION), true);
  assert.ok(RETROSPECTIVE_ACTION_IDS.includes(RETROSPECTIVE_BATCH_EXTRACTED_ACTION));
  assert.equal(isAllowedRunDecisionAction(decision, RETROSPECTIVE_BATCH_EXTRACTED_ACTION), true);
  assert.equal(isAllowedRunDecisionAction(decision, 'accept'), true);
  assert.equal(isAllowedRunDecisionAction(decision, 'dismiss'), true);
  assert.equal(isAllowedRunDecisionAction(decision, 'unknown-action'), false);
});

test('batch-extracted is rejected on non-retrospective decisions even if listed in actions', () => {
  const gate = retrospectiveDecision({
    type: 'engine_human_gate',
    actions: [
      { id: 'approve-publish', label: 'Approve', style: 'primary' },
      { id: RETROSPECTIVE_BATCH_EXTRACTED_ACTION, label: 'Batch-extracted', style: 'secondary' },
    ],
  });
  assert.equal(isAllowedRunDecisionAction(gate, RETROSPECTIVE_BATCH_EXTRACTED_ACTION), false);
  assert.equal(isAllowedRunDecisionAction(gate, 'approve-publish'), true);
});

test('buildRunResolveDecisionParams and buildRunDecisionActionRequest accept batch-extracted', () => {
  const params = buildRunResolveDecisionParams({
    runId: 'run-1',
    decision: { id: 'retro-1' },
    actionId: RETROSPECTIVE_BATCH_EXTRACTED_ACTION,
  });
  assert.deepEqual(params, {
    runId: 'run-1',
    decisionId: 'retro-1',
    actionId: 'batch-extracted',
  });

  const request = buildRunDecisionActionRequest({
    runId: 'run-1',
    decision: { id: 'retro-1', type: 'retrospective' },
    actionId: RETROSPECTIVE_BATCH_EXTRACTED_ACTION,
  });
  assert.deepEqual(request, {
    method: 'run.resolveDecision',
    params,
  });
});

test('retrospectiveResolvedActionPresentation distinguishes batch-extracted from accept and dismiss', () => {
  const accepted = retrospectiveResolvedActionPresentation('accept');
  const batchExtracted = retrospectiveResolvedActionPresentation(
    RETROSPECTIVE_BATCH_EXTRACTED_ACTION,
  );
  const rejected = retrospectiveResolvedActionPresentation('rework');
  const dismissed = retrospectiveResolvedActionPresentation('dismiss');
  const superseded = retrospectiveResolvedActionPresentation('superseded');
  const unknown = retrospectiveResolvedActionPresentation('custom-action');

  assert.equal(batchExtracted.actionId, 'batch-extracted');
  assert.equal(batchExtracted.badgeLabel, 'Batch-extracted');
  assert.equal(batchExtracted.tone, 'accent');
  assert.notEqual(batchExtracted.badgeLabel, accepted.badgeLabel);
  assert.notEqual(batchExtracted.badgeLabel, dismissed.badgeLabel);
  assert.notEqual(batchExtracted.tone, accepted.tone);
  assert.notEqual(batchExtracted.tone, dismissed.tone);

  assert.equal(accepted.badgeLabel, 'Accepted');
  assert.equal(accepted.tone, 'positive');
  assert.equal(rejected.badgeLabel, 'Rejected');
  assert.equal(rejected.tone, 'warning');
  assert.equal(dismissed.badgeLabel, 'Dismissed');
  assert.equal(dismissed.tone, 'muted');
  assert.equal(superseded.badgeLabel, 'Superseded');
  assert.equal(unknown.badgeLabel, 'custom-action');
});
