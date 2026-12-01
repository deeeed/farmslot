import assert from 'node:assert/strict';
import test from 'node:test';

import type { Run } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

import {
  renderPipelineControls,
  renderReviewRecoveryStatus,
  renderRunPipelineSummary,
  runPipelineSummaryModel,
} from './run-pipeline-panels.js';

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    familyId: 'family-1',
    lane: 'production',
    flowType: 'dev',
    status: 'monitoring',
    project: 'farmslot-farm',
    ticketOrPr: 'TAT-4145',
    slotId: 'slot-1',
    branch: 'feat/tat-4145',
    taskFile: '/tmp/TASK.md',
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, runner: 'claude', model: 'opus' },
    createdAt: '2026-10-18T00:00:00.000Z',
    updatedAt: '2026-10-18T00:00:00.000Z',
    ...overrides,
  };
}

const handlers = { pause: () => undefined, resume: () => undefined, cancel: () => undefined };

test('a run held for a result decision offers no Cancel: Close on the decision ends it', () => {
  assert.match(litText(renderPipelineControls(makeRun(), handlers)), />\s*Cancel\s*</);
  assert.doesNotMatch(
    litText(renderPipelineControls(makeRun({ status: 'needs-decision' }), handlers)),
    /Cancel/,
  );
});

test('review-failed renders an amber warning attributed to the reviewer instead of terminal FAILURE blaming the worker', () => {
  const reviewFailed = makeRun({
    status: 'review-failed',
    error: 'Missing environment variable: CODEX_LB_API_KEY',
    metrics: {
      nudgeCount: 0,
      runner: 'claude',
      model: 'opus',
      disposition: 'fixed',
      durationMs: 6_538_000,
    },
    steps: [
      { name: 'dispatch', status: 'done' },
      { name: 'monitor', status: 'done' },
      {
        name: 'review',
        status: 'failed',
        durationMs: 4_000,
        detail: 'Missing environment variable: CODEX_LB_API_KEY',
        inputs: {
          reviewSelection: { runner: 'codex', model: 'gpt-6.2-sol' },
        },
      },
      { name: 'complete', status: 'skipped' },
    ],
    engineState: {
      publishGate: {
        reviewRecovery: {
          status: 'operator-required',
          attempts: 1,
          startedAt: '2026-10-18T00:05:00.000Z',
          updatedAt: '2026-10-18T00:05:04.000Z',
          lastError: 'Missing environment variable: CODEX_LB_API_KEY',
        },
      },
    },
  });

  const model = runPipelineSummaryModel(reviewFailed);
  assert.deepEqual(model, {
    tone: 'warn',
    icon: '!',
    label: 'Review step failed',
    duration: '4s',
    cost: '',
    engineLabel: 'reviewer: codex/gpt-6.2-sol',
    nudgeCount: 0,
  });

  const summaryHtml = litText(renderRunPipelineSummary(reviewFailed));
  assert.match(summaryHtml, /data-tone=warn/);
  assert.match(summaryHtml, /Review step failed/);
  assert.match(summaryHtml, /reviewer: codex\/gpt-6\.2-sol/);
  assert.doesNotMatch(summaryHtml, /claude\/opus/);
  assert.doesNotMatch(summaryHtml, /\bfailure\b/i);

  const recoveryHtml = litText(renderReviewRecoveryStatus(reviewFailed));
  assert.match(recoveryHtml, /review-recovery review-failed/);
  assert.match(recoveryHtml, /Review step failed \(codex\/gpt-6\.2-sol\) — slot held for retry/);
  assert.match(recoveryHtml, /Missing environment variable: CODEX_LB_API_KEY/);
});

test('continuing active runs never render a terminal FAILURE summary banner', () => {
  const continuing = makeRun({
    status: 'reviewing',
    metrics: {
      nudgeCount: 0,
      runner: 'claude',
      model: 'opus',
      outcome: 'failure',
      durationMs: 60_000,
    },
    steps: [
      { name: 'dispatch', status: 'done' },
      { name: 'monitor', status: 'done' },
      { name: 'review', status: 'running' },
    ],
  });
  assert.equal(runPipelineSummaryModel(continuing), null);
  assert.equal(litText(renderRunPipelineSummary(continuing)), '');
});

test('terminal failed run where only review failed attributes failure to reviewer and avoids blaming worker', () => {
  const legacyReviewFail = makeRun({
    status: 'failed',
    error: 'Missing environment variable: CODEX_LB_API_KEY',
    metrics: {
      nudgeCount: 0,
      runner: 'claude',
      model: 'opus',
      outcome: 'failure',
      disposition: 'fixed',
      durationMs: 6_538_000,
    },
    agentContexts: [
      {
        id: 'dev',
        role: 'dev',
        label: 'Worker',
        status: 'complete',
        runId: 'run-1',
        slotId: 'slot-1',
        runner: 'claude',
        model: 'opus',
      },
      {
        id: 'review-1',
        role: 'review',
        label: 'Review',
        status: 'failed',
        runId: 'run-1',
        slotId: 'slot-1',
        runner: 'codex',
        model: 'gpt-6.2-sol',
      },
    ],
    steps: [
      { name: 'dispatch', status: 'done' },
      { name: 'monitor', status: 'done' },
      {
        name: 'review',
        status: 'failed',
        detail: 'Missing environment variable: CODEX_LB_API_KEY',
      },
      { name: 'complete', status: 'skipped' },
    ],
  });

  const model = runPipelineSummaryModel(legacyReviewFail);
  assert.equal(model?.tone, 'warn');
  assert.equal(model?.label, 'Review step failed');
  assert.equal(model?.engineLabel, 'reviewer: codex/gpt-6.2-sol');

  // Without reviewer metadata, still must not blame claude/opus.
  const withoutReviewerMeta = makeRun({
    ...legacyReviewFail,
    agentContexts: [],
  });
  const modelNoReviewer = runPipelineSummaryModel(withoutReviewerMeta);
  assert.equal(modelNoReviewer?.tone, 'warn');
  assert.equal(modelNoReviewer?.engineLabel, '');

  // Genuine implementation failure stays red FAILURE attributed to worker.
  const workerFail = makeRun({
    status: 'failed',
    metrics: {
      nudgeCount: 0,
      runner: 'claude',
      model: 'opus',
      outcome: 'failure',
      durationMs: 120_000,
    },
    steps: [
      { name: 'dispatch', status: 'done' },
      { name: 'monitor', status: 'failed', detail: 'Worker crashed' },
      { name: 'review', status: 'skipped' },
    ],
  });
  const workerFailModel = runPipelineSummaryModel(workerFail);
  assert.equal(workerFailModel?.tone, 'fail');
  assert.equal(workerFailModel?.label, 'failure');
  assert.equal(workerFailModel?.engineLabel, 'claude/opus');
});
