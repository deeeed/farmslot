import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES,
  type Run,
  runListRow,
  trimRunForList,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';

import {
  computePackageRefreshStatus,
  isPostGateReviewOrFixInFlight,
  isRecoverablePublishFailure,
  pipelineStepTone,
  pipelineToneColor,
  publicationReviewVerdictStatus,
  publicationReviewVerdictTone,
} from './run-pipeline-status.js';

test('publication review issues are reworkable (warn), not terminal fail', () => {
  assert.equal(publicationReviewVerdictStatus('issues'), 'failed');
  assert.equal(publicationReviewVerdictTone('issues'), 'warn');
  assert.equal(pipelineToneColor('warn'), colors.statusWarn);
});

test('publication review failed is terminal red', () => {
  assert.equal(publicationReviewVerdictStatus('failed'), 'failed');
  assert.equal(publicationReviewVerdictTone('failed'), 'fail');
  assert.equal(pipelineToneColor('fail'), colors.statusFail);
});

test('publication review pass is green done', () => {
  assert.equal(publicationReviewVerdictStatus('pass'), 'done');
  assert.equal(publicationReviewVerdictTone('pass'), 'ok');
});

test('pipelineStepTone uses review verdict outputs for mini+canvas parity', () => {
  assert.equal(
    pipelineStepTone({
      name: 'requested 1',
      status: 'failed',
      outputs: { verdict: 'issues' },
    }),
    'warn',
  );
  assert.equal(
    pipelineStepTone({
      name: 'requested 2',
      status: 'failed',
      outputs: { verdict: 'failed' },
    }),
    'fail',
  );
  assert.equal(
    pipelineStepTone({
      name: 'requested 3',
      status: 'done',
      outputs: { verdict: 'pass' },
    }),
    'ok',
  );
});

test('a blocked review reads amber on the canvas and in the mini, whatever its verdict', () => {
  assert.equal(
    pipelineStepTone({ name: 'review', status: 'blocked', outputs: { verdict: 'blocked' } }),
    'warn',
  );
  assert.equal(
    pipelineStepTone({ name: 'finalize', status: 'blocked', detail: 'hard crash' }),
    'warn',
  );
});

test('package-refresh after issues is orange rework, terminal only after review failed', () => {
  assert.equal(
    pipelineStepTone({
      name: 'package-refresh',
      status: 'failed',
      outputs: { lastReviewVerdict: 'issues' },
    }),
    'warn',
  );
  assert.equal(
    pipelineStepTone({
      name: 'package refresh',
      status: 'failed',
      outputs: { lastReviewVerdict: 'failed' },
    }),
    'fail',
  );
  assert.equal(pipelineStepTone({ name: 'package-refresh', status: 'done' }), 'ok');
});

test('finalize package-changed failure is recoverable orange', () => {
  assert.ok(isRecoverablePublishFailure('Package changed; refresh package and re-review'));
  assert.equal(
    pipelineStepTone(
      {
        name: 'finalize',
        status: 'failed',
        detail: 'Package changed; refresh package and re-review before publishing (draft body)',
      },
      { runError: 'Package changed; refresh package and re-review before publishing (draft body)' },
    ),
    'warn',
  );
  assert.equal(
    pipelineStepTone({ name: 'finalize', status: 'failed', detail: 'hard crash' }),
    'fail',
  );
  assert.equal(
    pipelineStepTone({
      name: 'publish',
      status: 'failed',
      detail: 'Package changed; refresh package and re-review before publishing',
    }),
    'warn',
  );
});

test('review issues and operator holds stay amber after fix attempts run out', () => {
  assert.equal(
    pipelineStepTone({
      name: 'review',
      status: 'failed',
      outputs: { verdict: 'issues', maxRetriesExhausted: false },
    }),
    'warn',
  );
  assert.equal(
    pipelineStepTone({
      name: 'review',
      status: 'failed',
      outputs: { verdict: 'issues', maxRetriesExhausted: true },
    }),
    'warn',
  );
  assert.equal(
    pipelineStepTone({
      name: 'review',
      status: 'failed',
      detail: 'Review fix needs a person to decide the remaining issues.',
      outputs: { verdict: 'blocked', retryCount: 2, maxRetries: 2 },
    }),
    'warn',
  );
  assert.equal(
    pipelineStepTone({
      name: 'review',
      status: 'failed',
      detail: 'Reviewer process crashed',
      outputs: { verdict: 'failed', maxRetriesExhausted: true },
    }),
    'fail',
  );
  assert.equal(
    pipelineStepTone({
      name: 'review',
      status: 'failed',
      detail: 'Engine failed to record the completed review',
      outputs: { verdict: 'pass' },
    }),
    'fail',
  );
  assert.equal(pipelineStepTone({ name: 'review', status: 'failed' }), 'muted');
});

test('package-refresh stays pending while post-gate re-review or fix is in flight', () => {
  const failedStatuses = ['failed', 'failed'] as const;
  assert.equal(computePackageRefreshStatus(failedStatuses), 'failed');

  // Sticky progress detail alone must NOT keep package-refresh pending after settle.
  assert.equal(
    computePackageRefreshStatus(failedStatuses, {
      steps: [
        {
          name: 'human-gate',
          status: 'running',
          detail: 'Worker fix complete; running claude re-review (2)...',
        },
      ],
      agentContexts: [{ id: 'rev1-claude', role: 'review', status: 'complete' } as never],
      engineState: {},
    }),
    'failed',
  );

  assert.equal(
    isPostGateReviewOrFixInFlight({
      steps: [
        {
          name: 'human-gate',
          status: 'running',
          detail: 'Reviewer found 8 issue(s); worker applying fixes (1/3)...',
        },
      ],
      agentContexts: [],
      engineState: {},
    }),
    false,
  );

  assert.equal(
    computePackageRefreshStatus(failedStatuses, {
      steps: [{ name: 'human-gate', status: 'running', detail: 'waiting' }],
      agentContexts: [{ id: 'rev1-claude', role: 'review', status: 'working' } as never],
      engineState: {},
    }),
    'pending',
  );

  assert.equal(
    computePackageRefreshStatus(failedStatuses, {
      steps: [{ name: 'human-gate', status: 'running', detail: 'waiting' }],
      agentContexts: [{ id: 'rev1-claude', role: 'review', status: 'launching' } as never],
      engineState: {},
    }),
    'pending',
  );

  assert.equal(
    computePackageRefreshStatus(failedStatuses, {
      steps: [{ name: 'human-gate', status: 'running', detail: 'waiting' }],
      agentContexts: [],
      engineState: {
        publishGate: {
          reviewSequence: [{ runner: 'claude', model: null, effort: null, mode: 'cold' }],
        },
      } as never,
    }),
    'pending',
  );
});

// The mini pipeline colours review steps from their outputs: a served slim row, the full run
// and an old cached row give each step the same tone.
test('review step tones are the same from the served slim row, the full run and an old cached row', () => {
  const full: Run = {
    id: 'run-tone',
    familyId: 'family-tone',
    lane: 'production',
    flowType: 'fix-bug',
    status: 'reviewing',
    project: 'demo',
    ticketOrPr: 'DEMO-2',
    slotId: null,
    branch: null,
    taskFile: null,
    steps: [
      {
        name: 'review',
        status: 'failed',
        outputs: { verdict: 'issues', issues: [{ file: 'a.ts', description: 'x'.repeat(500) }] },
      },
      { name: 'requested 1', status: 'failed', outputs: { reviewVerdict: 'pass' } },
      {
        name: 'review',
        status: 'failed',
        outputs: { verdict: 'issues', maxRetriesExhausted: true },
      },
    ],
    decisions: [],
    metrics: { nudgeCount: 0, runner: null, model: null },
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
  };
  const tones = (run: Pick<Run, 'steps'>) =>
    run.steps.map((step) => pipelineStepTone({ ...step, status: step.status }));
  const expected = tones(full);
  assert.deepEqual(expected, ['warn', 'ok', 'warn']);
  assert.deepEqual(tones(runListRow(full)), expected);
  assert.deepEqual(tones(trimRunForList(full)), expected);

  // The engine can hold a delivered result before a reviewer returns a verdict.
  const reason = 'The review round budget is spent. Extend the review budget to continue.';
  const held: Run = {
    ...full,
    status: 'needs-decision',
    error: reason,
    steps: [
      {
        name: 'review',
        status: 'failed',
        detail: reason,
        outputs: {
          reviewLaunchRejection: {
            code: PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES.roundLimitReached,
            message: reason,
            details: { retainedBudget: 'x'.repeat(600) },
          },
        },
      },
    ],
    decisions: [
      {
        id: 'held',
        type: 'engine_result_decision',
        title: 'Decide on the run result',
        description: reason,
        createdAt: full.updatedAt,
        actions: [],
        payload: {
          kind: 'result-decision',
          stoppedAt: 'review',
          reason,
          delivered: { headSha: '0123456789abcdef' },
          findingsDigest: 'sha256:review',
          actions: [],
        },
      },
    ],
  };
  const slim = runListRow(held);
  const olderSlim = { ...slim, steps: [{ ...slim.steps[0], outputs: {} }] };
  for (const run of [held, slim, olderSlim]) {
    assert.equal(pipelineStepTone(run.steps[0], { runError: run.error, run }), 'warn');
  }

  // Publication can proceed to a gate while an admission refusal closes Review as done.
  const publishGate: Run = {
    ...held,
    status: 'human-gating',
    steps: [{ ...held.steps[0], status: 'done' }],
    decisions: [],
  };
  const slimPublishGate = runListRow(publishGate);
  for (const run of [publishGate, slimPublishGate]) {
    assert.equal(pipelineStepTone(run.steps[0], { runError: run.error, run }), 'warn');
  }

  // A run held in `review-failed` paints the failed review node amber (recoverable), not terminal red.
  const reviewFailed: Run = {
    ...full,
    status: 'review-failed',
    error: 'Missing environment variable: CODEX_LB_API_KEY',
    steps: [
      {
        name: 'review',
        status: 'failed',
        detail: 'Missing environment variable: CODEX_LB_API_KEY',
      },
    ],
  };
  for (const run of [reviewFailed, runListRow(reviewFailed)]) {
    assert.equal(pipelineStepTone(run.steps[0], { runError: run.error, run }), 'warn');
  }
});
