import assert from 'node:assert/strict';
import test from 'node:test';

import { deriveDecisionDockState, evaluateDecisionActions } from './decision-dock-model';

test('deriveDecisionDockState hides dock for resolved or empty decisions', () => {
  assert.deepEqual(
    deriveDecisionDockState({
      resolved: true,
      isHumanGate: false,
      isResultDecision: false,
      requiresInlineSlotSelection: false,
      actions: [{ id: 'approve', label: 'Approve', style: 'primary', disabled: false }],
    }),
    { kind: 'hidden' },
  );

  assert.deepEqual(
    deriveDecisionDockState({
      resolved: false,
      isHumanGate: false,
      isResultDecision: false,
      requiresInlineSlotSelection: false,
      actions: [],
    }),
    { kind: 'hidden' },
  );
});

test('deriveDecisionDockState returns jump state for human gate, result decision, and unselected slot picker', () => {
  const humanGate = deriveDecisionDockState({
    resolved: false,
    isHumanGate: true,
    isResultDecision: false,
    requiresInlineSlotSelection: false,
    actions: [{ id: 'approve', label: 'Approve', style: 'primary', disabled: false }],
  });
  assert.equal(humanGate.kind, 'jump');
  assert.equal(humanGate.label, 'Jump to Actions ↓');

  const resultDecision = deriveDecisionDockState({
    resolved: false,
    isHumanGate: false,
    isResultDecision: true,
    requiresInlineSlotSelection: false,
    actions: [{ id: 'accept', label: 'Accept', style: 'primary', disabled: false }],
  });
  assert.equal(resultDecision.kind, 'jump');

  const slotPicker = deriveDecisionDockState({
    resolved: false,
    isHumanGate: false,
    isResultDecision: false,
    requiresInlineSlotSelection: true,
    actions: [{ id: 'pick', label: 'Assign slot', style: 'primary', disabled: true }],
  });
  assert.equal(slotPicker.kind, 'jump');
  assert.match(slotPicker.hint, /candidate slot/i);
});

test('deriveDecisionDockState promotes primary action and caps secondary actions at 2 with overflow', () => {
  const state = deriveDecisionDockState({
    resolved: false,
    isHumanGate: false,
    isResultDecision: false,
    requiresInlineSlotSelection: false,
    actions: [
      { id: 'reject', label: 'Reject', style: 'danger', disabled: false },
      { id: 'approve', label: 'Approve', style: 'primary', disabled: false },
      { id: 'park', label: 'Park', style: 'secondary', disabled: false },
      { id: 'retry', label: 'Retry', style: 'secondary', disabled: true },
      {
        id: 'request-review',
        label: 'Review',
        style: 'secondary',
        disabled: false,
        requiresInlineForm: true,
      },
    ],
  });

  assert.equal(state.kind, 'actions');
  assert.equal(state.primary?.id, 'approve');
  assert.deepEqual(
    state.secondary.map((item) => item.id),
    ['reject', 'park'],
  );
  assert.equal(state.overflowCount, 2);
});

test('deriveDecisionDockState falls back to jump when all actions require inline forms', () => {
  const state = deriveDecisionDockState({
    resolved: false,
    isHumanGate: false,
    isResultDecision: false,
    requiresInlineSlotSelection: false,
    actions: [
      {
        id: 'request-review',
        label: 'Request review',
        style: 'secondary',
        disabled: false,
        requiresInlineForm: true,
      },
    ],
  });

  assert.equal(state.kind, 'jump');
  assert.equal(state.label, 'Jump to Actions ↓');
});

test('deriveDecisionDockState selects non-danger action as primary when no explicit primary style exists', () => {
  const state = deriveDecisionDockState({
    resolved: false,
    isHumanGate: false,
    isResultDecision: false,
    requiresInlineSlotSelection: false,
    actions: [
      { id: 'abort', label: 'Abort', style: 'danger', disabled: false },
      { id: 'continue', label: 'Continue', style: 'secondary', disabled: false },
    ],
  });

  assert.equal(state.kind, 'actions');
  assert.equal(state.primary?.id, 'continue');
  assert.deepEqual(
    state.secondary.map((item) => item.id),
    ['abort'],
  );
  assert.equal(state.overflowCount, 0);
});

test('evaluateDecisionActions computes disabled and requiresInlineForm flags consistently', () => {
  const evaluated = evaluateDecisionActions(
    [
      { id: 'approve', label: 'Approve', style: 'primary' },
      { id: 'request-review', label: 'Request review', style: 'secondary' },
      { id: 'approve-attested', label: 'Approve attested', style: 'primary' },
      { id: 'post', label: 'Post', style: 'primary' },
      { id: 'pick', label: 'Pick', style: 'primary' },
    ],
    {
      actionsCurrent: true,
      withheldActionIds: new Set(['approve']),
      attestedActionId: 'approve-attested',
      attestationValid: false,
      hasRunMeta: true,
      isReviewPosting: true,
      reviewPostBlocked: true,
      hasSlotPicker: true,
      hasSelectedSlot: false,
    },
  );
  assert.equal(evaluated[0]?.disabled, true);
  assert.equal(evaluated[1]?.requiresInlineForm, true);
  assert.equal(evaluated[2]?.disabled, true);
  assert.equal(evaluated[2]?.requiresInlineForm, true);
  assert.equal(evaluated[3]?.disabled, true);
  assert.equal(evaluated[4]?.disabled, true);
});

test('deriveDecisionDockState hides dock when embedded in another scroll view', () => {
  assert.deepEqual(
    deriveDecisionDockState({
      embedded: true,
      resolved: false,
      isHumanGate: false,
      isResultDecision: false,
      requiresInlineSlotSelection: false,
      actions: [{ id: 'approve', label: 'Approve', style: 'primary', disabled: false }],
    }),
    { kind: 'hidden' },
  );
});

test('evaluateDecisionActions disables all dock actions when actionsCurrent is false', () => {
  const evaluated = evaluateDecisionActions(
    [
      { id: 'approve', label: 'Approve', style: 'primary' },
      { id: 'reject', label: 'Reject', style: 'danger' },
    ],
    {
      actionsCurrent: false,
      withheldActionIds: new Set<string>(),
      attestedActionId: 'approve-attested',
      attestationValid: true,
      hasRunMeta: true,
      isReviewPosting: false,
      reviewPostBlocked: false,
      hasSlotPicker: false,
      hasSelectedSlot: false,
    },
  );
  const dock = deriveDecisionDockState({
    resolved: false,
    isHumanGate: false,
    isResultDecision: false,
    requiresInlineSlotSelection: false,
    actions: evaluated,
  });
  assert.equal(dock.kind, 'actions');
  assert.equal(dock.primary?.disabled, true);
  assert.equal(dock.secondary[0]?.disabled, true);
});

test('evaluateDecisionActions disables attested action with valid reason when runMeta is missing', () => {
  const evaluated = evaluateDecisionActions(
    [{ id: 'approve-attested', label: 'Approve attested', style: 'primary' }],
    {
      actionsCurrent: true,
      withheldActionIds: new Set<string>(),
      attestedActionId: 'approve-attested',
      attestationValid: true,
      hasRunMeta: false,
      isReviewPosting: false,
      reviewPostBlocked: false,
      hasSlotPicker: false,
      hasSelectedSlot: false,
    },
  );
  assert.equal(evaluated[0]?.requiresInlineForm, false);
  assert.equal(evaluated[0]?.disabled, true);
  const dock = deriveDecisionDockState({
    resolved: false,
    isHumanGate: false,
    isResultDecision: false,
    requiresInlineSlotSelection: false,
    actions: evaluated,
  });
  assert.equal(dock.kind, 'actions');
  assert.equal(dock.primary?.id, 'approve-attested');
  assert.equal(dock.primary?.disabled, true);
});
