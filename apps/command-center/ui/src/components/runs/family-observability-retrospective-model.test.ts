import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  FamilyObservabilityRunSummary,
  FamilyObservabilitySnapshot,
  RetrospectivePayload,
  RunDecision,
} from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

import {
  pendingRetrospectiveDecision,
  resolvedRetrospectiveDecision,
  retrospectiveCiWatchLabel,
  retrospectiveCommentsSummary,
  retrospectivePayload,
  retrospectiveResolutionPresentation,
} from './family-observability-retrospective-model.js';
import { renderResolvedRetrospectiveDecision } from './family-observability-retrospective-renderers.js';
import { renderFamilyRunSelector } from './family-observability-run-selector-renderers.js';

function decision(overrides: Partial<RunDecision> = {}): RunDecision {
  return {
    id: 'decision-1',
    type: 'retrospective',
    title: 'Review run',
    description: 'Review run output',
    createdAt: '2026-05-01T00:00:00.000Z',
    actions: [{ id: 'accept', label: 'Accept' }],
    ...overrides,
  } as RunDecision;
}

function run(decisions: RunDecision[] = []): Pick<FamilyObservabilityRunSummary, 'decisions'> {
  return { decisions } as Pick<FamilyObservabilityRunSummary, 'decisions'>;
}

test('pendingRetrospectiveDecision returns the first unresolved retrospective decision', () => {
  const resolved = decision({ id: 'resolved', resolvedAt: '2026-05-01T01:00:00.000Z' });
  const other = decision({ id: 'other', type: 'engine_other' });
  const pending = decision({ id: 'pending' });

  assert.equal(pendingRetrospectiveDecision(run([resolved, other, pending]))?.id, 'pending');
  assert.equal(pendingRetrospectiveDecision(run([resolved, other])), null);
});

test('retrospectivePayload only accepts canonical retrospective payloads', () => {
  const payload: RetrospectivePayload = {
    kind: 'retrospective',
    outcome: 'success',
    whatThisIs: 'Review this run',
    actionEffects: [],
  };

  assert.equal(retrospectivePayload(decision({ payload })), payload);
  assert.equal(
    retrospectivePayload(
      decision({
        payload: { kind: 'collision', ticketSlug: 'ticket', existingDirs: [], priorRunIds: [] },
      }),
    ),
    undefined,
  );
  assert.equal(retrospectivePayload(null), undefined);
});

test('retrospective labels preserve existing fallback text', () => {
  const payload: RetrospectivePayload = {
    kind: 'retrospective',
    outcome: 'success',
    whatThisIs: 'Review this run',
    actionEffects: [],
    ciWatch: { result: 'passed', passed: 3, total: 4 },
    commentsTriageSummary: {
      total: 5,
      real: 2,
      falsePositive: 1,
      outOfScope: 1,
      fixed: 1,
      actionablePaths: ['a.ts', 'b.ts'],
    },
  };

  assert.equal(retrospectiveCiWatchLabel(payload), 'passed · 3/4');
  assert.equal(
    retrospectiveCommentsSummary(payload),
    '5 total · 2 REAL · 1 fixed · paths: a.ts, b.ts',
  );
  assert.equal(
    retrospectiveCiWatchLabel({
      kind: 'retrospective',
      outcome: 'success',
      whatThisIs: 'Review this run',
      actionEffects: [],
    }),
    null,
  );
});

test('resolvedRetrospectiveDecision prefers non-superseded resolutions and surfaces batch-extracted', () => {
  const superseded = decision({
    id: 'superseded-retro',
    resolvedAt: '2026-05-01T01:00:00.000Z',
    resolvedAction: 'superseded',
  });
  const batchExtracted = decision({
    id: 'batch-retro',
    resolvedAt: '2026-05-01T02:00:00.000Z',
    resolvedAction: 'batch-extracted',
  });
  assert.equal(resolvedRetrospectiveDecision(run([superseded, batchExtracted]))?.id, 'batch-retro');
  assert.equal(resolvedRetrospectiveDecision(run([superseded]))?.id, 'superseded-retro');
  assert.equal(resolvedRetrospectiveDecision(run([decision({ id: 'pending' })])), null);

  const presentation = retrospectiveResolutionPresentation(batchExtracted);
  assert.equal(presentation?.badgeLabel, 'Batch-extracted');
  assert.equal(presentation?.tone, 'accent');
  assert.equal(retrospectiveResolutionPresentation(decision({ id: 'pending' })), null);
});

test('renderResolvedRetrospectiveDecision renders distinct badges for batch-extracted, accept, and dismiss', () => {
  const batchRendered = litText(
    renderResolvedRetrospectiveDecision({
      decision: decision({
        resolvedAt: '2026-05-01T02:00:00.000Z',
        resolvedAction: 'batch-extracted',
        payload: {
          kind: 'retrospective',
          outcome: 'success',
          whatThisIs: 'Review this run',
          actionEffects: [],
        },
      }),
    }),
  );
  const acceptRendered = litText(
    renderResolvedRetrospectiveDecision({
      decision: decision({
        resolvedAt: '2026-05-01T02:00:00.000Z',
        resolvedAction: 'accept',
      }),
    }),
  );
  const dismissRendered = litText(
    renderResolvedRetrospectiveDecision({
      decision: decision({
        resolvedAt: '2026-05-01T02:00:00.000Z',
        resolvedAction: 'dismiss',
      }),
    }),
  );

  assert.match(batchRendered, /Batch-extracted/);
  assert.match(batchRendered, /bulk retrospective pass/i);
  assert.match(acceptRendered, /Accepted/);
  assert.match(dismissRendered, /Dismissed/);
  assert.doesNotMatch(batchRendered, /Dismissed/);
  assert.doesNotMatch(batchRendered, /Accepted/);
});

test('renderFamilyRunSelector hides stale resolved retro badge when a new retrospective is pending', () => {
  const recipeQuality = {
    semantic: 'unknown' as const,
    source: 'missing' as const,
    reasoning: 'not captured',
  };
  const diffStat = { available: false, files: 0, additions: 0, deletions: 0 };
  const mkRun = (decisions: RunDecision[]): FamilyObservabilityRunSummary => ({
    runId: 'run-1',
    familyId: 'fam-1',
    flowType: 'fix-bug',
    lane: 'production',
    status: 'done',
    project: 'p',
    ticketOrPr: 'PROJ-1',
    slotId: 'slot-1',
    branch: 'fix/1',
    prNumber: null,
    summary: null,
    createdAt: '2026-05-01T00:00:00.000Z',
    updatedAt: '2026-05-01T01:00:00.000Z',
    workerReport: null,
    workerLearnings: null,
    recipeJson: null,
    recipeQualityArtifact: null,
    recipeQuality,
    diffStat,
    artifacts: [],
    learnings: [],
    steps: [],
    acceptanceCriteria: [],
    ciChecks: [],
    review: { verdict: null, summary: null, issues: [] },
    familyScope: null,
    missingData: [],
    decisions,
  });

  const resolvedOnly = mkRun([
    decision({
      id: 'old-retro',
      resolvedAt: '2026-05-01T01:00:00.000Z',
      resolvedAction: 'batch-extracted',
    }),
  ]);
  const withPending = mkRun([
    decision({
      id: 'old-retro',
      resolvedAt: '2026-05-01T01:00:00.000Z',
      resolvedAction: 'batch-extracted',
    }),
    decision({ id: 'new-retro' }),
  ]);

  const renderFor = (summary: FamilyObservabilityRunSummary) => {
    const snapshot: FamilyObservabilitySnapshot = {
      familyId: 'fam-1',
      familyRootTicketOrPr: 'PROJ-1',
      project: 'p',
      generatedAt: '2026-05-01T01:00:00.000Z',
      latestRunId: summary.runId,
      latestPrNumber: null,
      workflowState: 'complete',
      familyRunCount: 1,
      activeRunCount: 0,
      summary: 'Completed run',
      diffStat,
      evidence: [],
      recipeQuality,
      learnings: [],
      runs: [summary],
      relatedByTicket: [],
      missingData: [],
    };
    return litText(
      renderFamilyRunSelector({
        snapshot,
        selectedRun: summary,
        onSelectRun: () => {},
        onOpenSlot: () => {},
        renderRunDiffLink: () => '',
      }),
    );
  };

  assert.match(renderFor(resolvedOnly), /Retro: Batch-extracted/);
  assert.doesNotMatch(renderFor(withPending), /Retro: Batch-extracted/);
});
