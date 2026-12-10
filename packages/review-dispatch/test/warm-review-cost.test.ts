import assert from 'node:assert/strict';
import test from 'node:test';

import type { Run } from '@farmslot/protocol';

import { formatUsageCost, reviewChainCostView, runCostSummaryForRun } from '../src/index.js';

function warmReviewRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'warm-g2',
    familyId: 'fam-g2',
    project: 'fixture-project',
    ticketOrPr: 'owner/repo#1',
    flowType: 'review-pr',
    status: 'done',
    slotId: null,
    createdAt: '2026-12-10T11:00:00Z',
    updatedAt: '2026-12-10T11:10:00Z',
    steps: [],
    decisions: [],
    metrics: {
      nudgeCount: 0,
      runner: 'pi',
      model: 'litellm/fixture-model',
      costEstimate: 1.33,
      sessionUsageScope: 'review-generation-delta',
      reviewChainUsageTotal: {
        runner: 'pi',
        runnerSessionId: 'retained-session',
        role: 'review',
        source: 'runner-transcript',
        scope: 'session-total',
        measuredAt: '2026-12-10T11:10:00Z',
        costUsd: 2.71,
        costStatus: 'estimated',
      },
    },
    reviewResult: {
      session: {
        mode: 'warm',
        continuity: 'resumed',
        priorRunId: 'cold-g1',
        priorSessionId: 'retained-session',
        sessionId: 'retained-session',
      },
    },
    sessionUsage: [
      {
        runner: 'pi',
        runnerSessionId: 'retained-session',
        role: 'review',
        source: 'runner-transcript',
        scope: 'session-total',
        measuredAt: '2026-12-10T11:10:00Z',
        costUsd: 2.71,
        costStatus: 'estimated',
      },
    ],
    ...overrides,
  } as Run;
}

test('runCostSummaryForRun allocates persisted warm generation delta and exposes cumulative chain total', () => {
  const summary = runCostSummaryForRun(warmReviewRun());
  assert.ok(summary);
  assert.equal(summary.subtotal, 'Known subtotal +$1.33');
  assert.equal(summary.chainTotal, 'Chain total $2.71');
  assert.equal(summary.chainTotalCostUsd, 2.71);
  assert.equal(summary.coverage, '1 of 1 priced');
  const reviewPhase = summary.phases.find((phase) => phase.phase === 'Review');
  assert.equal(reviewPhase?.label, '+$1.33');
  assert.equal(reviewPhase?.detail, 'chain total $2.71');
});

test('runCostSummaryForRun exposes chain total for native run-delta warm reviews', () => {
  const run = warmReviewRun({
    sessionUsage: [
      {
        runner: 'pi',
        runnerSessionId: 'retained-session',
        role: 'review',
        source: 'runner-transcript',
        scope: 'run-delta',
        measuredAt: '2026-12-10T11:10:00Z',
        costUsd: 1.33,
        costStatus: 'estimated',
      },
    ],
  });
  const summary = runCostSummaryForRun(run);
  assert.ok(summary);
  assert.equal(summary.subtotal, 'Known subtotal +$1.33');
  assert.equal(summary.chainTotal, 'Chain total $2.71');
  assert.equal(summary.coverage, '1 of 1 priced');
});

test('runCostSummaryForRun keeps unpriced warm receipts unpriced rather than fabricating delta', () => {
  const run = warmReviewRun({
    sessionUsage: [
      {
        runner: 'pi',
        runnerSessionId: 'retained-session',
        role: 'review',
        source: 'runner-transcript',
        scope: 'session-total',
        measuredAt: '2026-12-10T11:10:00Z',
        costUsd: null,
        costStatus: 'unpriced',
      },
    ],
  });
  const summary = runCostSummaryForRun(run);
  assert.ok(summary);
  assert.equal(summary.subtotal, 'Known subtotal unavailable');
  assert.match(summary.coverage, /1 lifetime cost unallocated/);
});

test('reviewChainCostView formats cold costs, warm +deltas, and complete cumulative chain total', () => {
  const view = reviewChainCostView(
    [
      { generation: 1, mode: 'cold', costUsd: 1.38, chainTotalCostUsd: 1.38 },
      { generation: 2, mode: 'warm', costUsd: 1.33, chainTotalCostUsd: 2.71 },
    ],
    formatUsageCost,
  );
  assert.equal(view.totalCostUsd, 2.71);
  assert.equal(view.totalLabel, 'Total $2.71');
  assert.equal(view.formatEntryCost({ mode: 'cold', costUsd: 1.38 }), '$1.38');
  assert.equal(view.formatEntryCost({ mode: 'warm', costUsd: 1.33 }), '+$1.33');
  assert.equal(view.formatEntryChainTotal({ generation: 1, chainTotalCostUsd: 1.38 }), null);
  assert.equal(
    view.formatEntryChainTotal({ generation: 2, chainTotalCostUsd: 2.71 }),
    '$2.71 total',
  );
});
