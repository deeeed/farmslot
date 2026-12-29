import assert from 'node:assert/strict';
import test from 'node:test';

import type { RunStatus } from '@farmslot/protocol';
import { recoveredReviewFailureColor } from '@farmslot/review-dispatch';
import { colors } from '@farmslot/theme';

import {
  companionPipelineStepColor,
  companionRunStatusColor,
  companionRunStatusLabel,
  pipelineFocusIndex,
  pipelineFocusOffset,
  resolveRunPipelineSummaryDisplay,
  RUN_STATUS_ACTIVE_INDIGO,
  RUN_STATUS_GATE_VIOLET,
  RUN_STATUS_IN_PROGRESS_BLUE,
  type RunStatusBadgeInput,
} from './run-status-display';

test('companionRunStatusColor only uses red statusFail for terminally failed runs', () => {
  assert.equal(companionRunStatusColor('failed'), colors.statusFail);

  const nonTerminalOrRecoverable: RunStatus[] = [
    'created',
    'grading',
    'writing-task',
    'slot-finding',
    'preparing',
    'dispatching',
    'monitoring',
    'reviewing',
    'fixing',
    'review-failed',
    'reconciling',
    'completing',
    'human-gating',
    'needs-decision',
    'ci-watching',
    'paused',
    'blocked',
    'cancelled',
    'done',
  ];

  for (const status of nonTerminalOrRecoverable) {
    assert.notEqual(
      companionRunStatusColor(status),
      colors.statusFail,
      `${status} must never render as terminal red statusFail`,
    );
  }
});

test('companionRunStatusColor matches Command Center semantics for review-loop and lifecycle states', () => {
  assert.equal(companionRunStatusColor('reviewing'), RUN_STATUS_ACTIVE_INDIGO);
  assert.equal(companionRunStatusColor('fixing'), RUN_STATUS_ACTIVE_INDIGO);
  assert.equal(companionRunStatusColor('monitoring'), RUN_STATUS_ACTIVE_INDIGO);
  assert.equal(companionRunStatusColor('preparing'), RUN_STATUS_IN_PROGRESS_BLUE);
  assert.equal(companionRunStatusColor('dispatching'), RUN_STATUS_IN_PROGRESS_BLUE);
  assert.equal(companionRunStatusColor('human-gating'), RUN_STATUS_GATE_VIOLET);
  assert.equal(companionRunStatusColor('ci-watching'), RUN_STATUS_GATE_VIOLET);
  assert.equal(companionRunStatusColor('review-failed'), colors.statusWarn);
  assert.equal(companionRunStatusColor('reconciling'), colors.statusWarn);
  assert.equal(companionRunStatusColor('needs-decision'), colors.statusWarn);
  assert.equal(companionRunStatusColor('blocked'), colors.statusWarn);
  assert.equal(companionRunStatusColor('cancelled'), colors.statusWarn);
  assert.equal(companionRunStatusColor('done'), colors.statusOk);

  // Finished review still publishing to PR stays in-progress indigo, not done green.
  const publishing: RunStatusBadgeInput = {
    status: 'done',
    decisions: [],
    reviewPublication: {
      gate: {
        decisionId: 'decision-1',
        publication: {
          ownerId: 'owner',
          pr: { host: 'github.com', repo: 'owner/repo', number: 7 },
          requested: true,
          policy: {
            enabled: true,
            source: 'built-in',
            teamId: 'team-1',
            account: { host: 'github.com', login: 'publisher' },
          },
        },
      },
      checkedAt: '2026-12-01T00:00:00.000Z',
    },
  };
  assert.equal(companionRunStatusLabel(publishing), 'Publishing review');
  assert.equal(companionRunStatusColor(publishing), RUN_STATUS_ACTIVE_INDIGO);
});

test('companionPipelineStepColor never paints a failed step red unless the run is terminally failed', () => {
  assert.equal(companionPipelineStepColor('failed', 'failed'), colors.statusFail);
  assert.equal(companionPipelineStepColor('review-failed', 'failed'), colors.statusWarn);
  assert.equal(companionPipelineStepColor('reviewing', 'failed'), colors.statusWarn);
  assert.equal(companionPipelineStepColor('fixing', 'failed'), colors.statusWarn);
  assert.equal(companionPipelineStepColor('reconciling', 'failed'), colors.statusWarn);
  assert.equal(companionPipelineStepColor('human-gating', 'failed'), colors.statusWarn);
  assert.equal(companionPipelineStepColor('needs-decision', 'failed'), colors.statusWarn);
  assert.equal(
    companionPipelineStepColor('reviewing', 'failed', 'Reviewer timed out; retried'),
    recoveredReviewFailureColor,
  );
});

test('resolveRunPipelineSummaryDisplay never shows red FAILED for active review-loop states', () => {
  // review-failed -> amber "Review failed"
  const reviewFailed = resolveRunPipelineSummaryDisplay({
    run: { status: 'review-failed' },
    allDone: false,
    blocked: false,
  });
  assert.equal(reviewFailed.label, 'Review failed');
  assert.equal(reviewFailed.color, colors.statusWarn);

  // reconciling -> amber "Reconciling"
  const reconciling = resolveRunPipelineSummaryDisplay({
    run: { status: 'reconciling' },
    allDone: false,
    blocked: false,
  });
  assert.equal(reconciling.label, 'Reconciling');
  assert.equal(reconciling.color, colors.statusWarn);

  // fixing -> indigo "Fixing"
  const fixing = resolveRunPipelineSummaryDisplay({
    run: { status: 'fixing' },
    allDone: false,
    blocked: false,
  });
  assert.equal(fixing.label, 'Fixing');
  assert.equal(fixing.color, RUN_STATUS_ACTIVE_INDIGO);

  // reviewing with no running step (e.g. between rounds after a failed review step) -> indigo "Reviewing", NOT red "failed"
  const reviewingBetweenRounds = resolveRunPipelineSummaryDisplay({
    run: { status: 'reviewing' },
    allDone: false,
    blocked: false,
  });
  assert.equal(reviewingBetweenRounds.label, 'Reviewing');
  assert.equal(reviewingBetweenRounds.color, RUN_STATUS_ACTIVE_INDIGO);

  // active continuation with live activity -> neutral activity label with duration, NOT red
  const activeReview = resolveRunPipelineSummaryDisplay({
    run: { status: 'fixing' },
    activityLabel: 'Worker fixing 2 review findings · round 2',
    activeDuration: '45s',
    allDone: false,
    blocked: false,
  });
  assert.equal(activeReview.label, 'Worker fixing 2 review findings · round 2 · 45s');
  assert.equal(activeReview.color, colors.textMuted);

  // cancelled -> amber "cancelled" (matching Command Center)
  const cancelled = resolveRunPipelineSummaryDisplay({
    run: { status: 'cancelled' },
    allDone: false,
    blocked: false,
  });
  assert.equal(cancelled.label, 'cancelled');
  assert.equal(cancelled.color, colors.statusWarn);

  // genuinely terminally failed -> red "failed"
  const failed = resolveRunPipelineSummaryDisplay({
    run: { status: 'failed' },
    allDone: false,
    blocked: false,
  });
  assert.equal(failed.label, 'failed');
  assert.equal(failed.color, colors.statusFail);
});

test('a run waiting for a busy slot reads Queued, never as a blocked warning', () => {
  const picker = (queue?: object) => ({
    type: 'engine_no_suitable_slot',
    payload: { kind: 'slot_picker', queue },
  });
  const queued = {
    status: 'slot-finding',
    decisions: [picker({ slots: [{ slotId: 'q-1' }], total: 1 })],
  } as RunStatusBadgeInput;
  assert.equal(companionRunStatusLabel(queued), 'Queued');
  assert.notEqual(companionRunStatusColor(queued), colors.statusWarn);

  const blocked = { status: 'blocked', decisions: [picker()] } as RunStatusBadgeInput;
  assert.equal(companionRunStatusLabel(blocked), 'blocked');
  assert.equal(companionRunStatusColor(blocked), colors.statusWarn);
});

test('a pipeline centers the step it is at, so later steps are not cut off', () => {
  assert.equal(pipelineFocusIndex(['done', 'done', 'running', 'pending']), 2);
  assert.equal(pipelineFocusIndex(['done', 'blocked', 'pending']), 1);
  assert.equal(pipelineFocusIndex(['done', 'done']), 1);
  assert.equal(pipelineFocusOffset({ x: 500, width: 40 }, 300, 800), 370);
  assert.equal(pipelineFocusOffset({ x: 20, width: 40 }, 300, 800), 0);
  assert.equal(pipelineFocusOffset({ x: 760, width: 40 }, 300, 800), 500);
  assert.equal(pipelineFocusOffset({ x: 60, width: 40 }, 300, 200), 0);
});
