import assert from 'node:assert/strict';
import test from 'node:test';

import {
  HUMAN_GATE_DECISION_TYPE,
  type RecipeRunArtifactGroup,
  type Run,
  type RunDecision,
} from '@farmslot/protocol';

import {
  CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
  DECISION_EVIDENCE_RECIPE_RUN_PARAM,
  type VisualArtifactPair,
} from '../../lib/artifact-url';
import { type DecisionPresentation } from '../../lib/decision-presentation';

import {
  type DecisionDetail,
  decisionDetailFromRun,
  decisionScreenTitle,
  deriveDecisionDiffValue,
  deriveDecisionWorkspaceSummary,
  deriveOutputReviewContext,
  recipeRunIdForVisualPair,
  routeParamString,
  shortId,
  shouldRedirectToGateWorkspace,
  signalTarget,
} from './decision-workspace-model';

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1234567890',
    familyId: 'fam-abcdef1234',
    flowType: 'feature',
    ticketOrPr: 'PR #42',
    slotId: 'slot-1',
    branch: 'feat/test',
    prNumber: 42,
    project: 'farmslot',
    status: 'waiting_decision',
    phase: 'review-gate',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:01:00.000Z',
    decisions: [],
    steps: [],
    ...overrides,
  } as Run;
}

function makeDecision(overrides: Partial<DecisionDetail> = {}): DecisionDetail {
  return {
    id: 'dec-1',
    type: HUMAN_GATE_DECISION_TYPE,
    slotId: 'slot-1',
    title: 'Ready to publish',
    description: 'Check evidence',
    context: {},
    actions: [{ id: 'approve', label: 'Approve', style: 'primary' }],
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makePresentation(overrides: Partial<DecisionPresentation> = {}): DecisionPresentation {
  return {
    id: 'dec-1',
    kind: 'ready',
    kindLabel: 'Ready Gate',
    tone: 'ok',
    title: 'Ready to publish',
    summary: 'All checks green',
    description: 'Check evidence',
    runId: 'run-1234567890',
    familyId: 'fam-abcdef1234',
    slotId: 'slot-1',
    terminalSlotId: 'slot-1',
    branch: 'feat/test',
    runner: 'claude',
    model: 'opus',
    ticketOrPr: 'PR #42',
    prNumber: 42,
    project: 'farmslot',
    repo: 'deeeed/farmslot',
    diffStat: null,
    highlights: [],
    criteria: [],
    textSections: [],
    artifactManifest: [],
    actions: [{ id: 'approve', label: 'Approve', style: 'primary' }],
    ...overrides,
  };
}

test('routeParamString and shortId normalize route params and identifiers', () => {
  assert.equal(routeParamString(undefined), '');
  assert.equal(routeParamString('abc'), 'abc');
  assert.equal(routeParamString(['first', 'second']), 'first');
  assert.equal(routeParamString([]), '');

  assert.equal(shortId(null), '-');
  assert.equal(shortId(undefined), '-');
  assert.equal(shortId('short-id'), 'short-id');
  assert.equal(shortId('1234567890'), '1234567890');
  assert.equal(shortId('12345678901'), '12345678…');
});

test('decisionScreenTitle and shouldRedirectToGateWorkspace handle all gate kinds', () => {
  assert.equal(decisionScreenTitle('retrospective'), 'Retrospective');
  assert.equal(decisionScreenTitle('ready'), 'Ready Gate');
  assert.equal(decisionScreenTitle('review'), 'Review Gate');
  assert.equal(decisionScreenTitle('no-change'), 'Review Gate');

  assert.equal(shouldRedirectToGateWorkspace(false, 'run-1', 'ready'), true);
  assert.equal(shouldRedirectToGateWorkspace(false, 'run-1', 'review'), true);
  assert.equal(shouldRedirectToGateWorkspace(false, 'run-1', 'no-change'), true);
  assert.equal(shouldRedirectToGateWorkspace(false, 'run-1', 'retrospective'), true);
  assert.equal(shouldRedirectToGateWorkspace(true, 'run-1', 'ready'), false);
  assert.equal(shouldRedirectToGateWorkspace(false, null, 'ready'), false);
  assert.equal(shouldRedirectToGateWorkspace(false, 'run-1', undefined), false);
});

test('decisionDetailFromRun enriches decision with run context and metadata', () => {
  const run = makeRun({
    summary: 'Implemented refactor',
    metrics: { runner: 'claude', model: 'opus' } as Run['metrics'],
  });
  const runDecision: RunDecision = {
    id: 'dec-run-1',
    type: HUMAN_GATE_DECISION_TYPE,
    title: 'Publish PR',
    description: 'Review before publish',
    actions: [{ id: 'approve', label: 'Approve', style: 'primary' }],
    createdAt: '2026-01-01T00:00:00.000Z',
    context: { existing: true },
  };

  const detail = decisionDetailFromRun(run, runDecision);
  assert.equal(detail.slotId, 'slot-1');
  assert.equal(detail.context?.runId, run.id);
  assert.equal(detail.context?.familyId, run.familyId);
  assert.equal(detail.context?.existing, true);
  assert.deepEqual(detail.runMeta, {
    runId: run.id,
    familyId: run.familyId,
    flowType: 'feature',
    ticketOrPr: 'PR #42',
    prNumber: 42,
    branch: 'feat/test',
    runner: 'claude',
    model: 'opus',
    summary: 'Implemented refactor',
  });
});

test('deriveDecisionDiffValue follows diff stat, artifact, workspace, slot, none precedence', () => {
  assert.equal(
    deriveDecisionDiffValue({
      diffStat: { additions: 12, deletions: 4 },
      diffPath: 'changes.diff',
      diffAvailable: true,
      fallbackSlotId: 'slot-1',
    }),
    '+12 -4',
  );
  assert.equal(
    deriveDecisionDiffValue({
      diffPath: 'changes.diff',
      diffAvailable: true,
      fallbackSlotId: 'slot-1',
    }),
    'artifact',
  );
  assert.equal(
    deriveDecisionDiffValue({
      diffAvailable: true,
      fallbackSlotId: 'slot-1',
    }),
    'workspace',
  );
  assert.equal(
    deriveDecisionDiffValue({
      diffAvailable: false,
      fallbackSlotId: 'slot-1',
    }),
    'slot',
  );
  assert.equal(
    deriveDecisionDiffValue({
      diffAvailable: false,
      fallbackSlotId: null,
    }),
    'none',
  );
});

test('deriveOutputReviewContext resolves linked output-review payload for result decisions', () => {
  const outputReview = makeDecision({
    id: 'dec-out-1',
    payload: {
      kind: 'output-review',
      manifestDigest: 'sha256:abc',
      reportPath: 'report.md',
    },
  });
  const resultDecision = makeDecision({
    id: 'dec-res-1',
    payload: {
      kind: 'result-decision',
      outputReviewDecisionId: 'dec-out-1',
    } as DecisionDetail['payload'],
  });
  const run = makeRun({ decisions: [outputReview, resultDecision] });

  const resolved = deriveOutputReviewContext(resultDecision, run);
  assert.equal(resolved.outputReviewDecision?.id, 'dec-out-1');
  assert.equal(resolved.outputReviewPayload?.kind, 'output-review');

  const direct = deriveOutputReviewContext(outputReview, run);
  assert.equal(direct.outputReviewDecision?.id, 'dec-out-1');
  assert.equal(direct.outputReviewPayload?.kind, 'output-review');
});

function makeRecipeRunGroup(id: string, label: string, paths: string[]): RecipeRunArtifactGroup {
  return {
    id,
    label,
    groupKind: 'live-run',
    promoted: false,
    status: 'pass',
    source: 'recipe-run-live',
    recipeRunId: id,
    artifactRoot: null,
    artifactManifest: paths.map((path) => ({ path, purpose: 'screenshot' })),
    recipeJson: null,
    recipeQualityArtifact: null,
    qualityReport: null,
    workerLearnings: null,
    isStale: false,
    selectionReason: 'latest-run',
  };
}

test('recipeRunIdForVisualPair prefers direct recipeRunId then falls back to matching group', () => {
  const recipeRuns: RecipeRunArtifactGroup[] = [
    makeRecipeRunGroup('recipe-run-1', 'Recipe 1', ['before.png', 'after.png']),
    makeRecipeRunGroup('recipe-run-2', 'Recipe 2', ['other.png']),
  ];

  const directPair: VisualArtifactPair = {
    stem: 'pair-direct',
    before: {
      path: 'a.png',
      purpose: 'screenshot',
      url: 'http://example/a.png',
      recipeRunId: 'direct-before',
    },
    after: {
      path: 'b.png',
      purpose: 'screenshot',
      url: 'http://example/b.png',
      recipeRunId: 'direct-after',
    },
  };
  assert.equal(recipeRunIdForVisualPair(recipeRuns, directPair), 'direct-after');

  const matchedPair: VisualArtifactPair = {
    stem: 'pair-matched',
    before: { path: 'before.png', purpose: 'screenshot', url: 'http://example/before.png' },
    after: { path: 'after.png', purpose: 'screenshot', url: 'http://example/after.png' },
  };
  assert.equal(recipeRunIdForVisualPair(recipeRuns, matchedPair), 'recipe-run-1');

  assert.equal(recipeRunIdForVisualPair([], null), CURRENT_ARTIFACTS_RECIPE_RUN_PARAM);
});

test('signalTarget routes diff, compare, and artifact signals accurately', () => {
  assert.equal(signalTarget('Diff', null), null);

  const diffTarget = signalTarget('Diff', 'run-1', 'patch.diff', undefined, undefined, {
    decisionKind: 'ready',
  });
  assert.equal(diffTarget?.pathname, '/workspace/run/[runId]/diff');
  assert.equal(diffTarget?.params.path, 'patch.diff');
  assert.equal(diffTarget?.params.recipeRun, DECISION_EVIDENCE_RECIPE_RUN_PARAM);

  const compareTarget = signalTarget('Before/After', 'run-1', undefined, 'after.png', 'rr-9', {
    decisionKind: 'ready',
  });
  assert.equal(compareTarget?.pathname, '/workspace/run/[runId]/files');
  assert.equal(compareTarget?.params.recipeRun, 'rr-9');
  assert.equal(compareTarget?.params.artifact, 'after.png');
});

test('deriveDecisionWorkspaceSummary computes gate ids, recipe scope, diff value, and focus path', () => {
  const decision = makeDecision({ id: 'dec-ready' });
  const presentation = makePresentation({
    kind: 'ready',
    diffStat: { files: 1, additions: 5, deletions: 2 },
  });
  const summary = deriveDecisionWorkspaceSummary({
    decision,
    presentation,
    sourceRun: makeRun(),
    taskProgress: null,
    recipeArtifactCount: 3,
    routeRecipeRun: ['rr-42'],
    requestedArtifactPath: '',
    diffArtifactPath: 'changes.diff',
  });

  assert.equal(summary.readyDecisionId, 'dec-ready');
  assert.equal(summary.reviewDecisionId, null);
  assert.equal(summary.retroDecisionId, null);
  assert.equal(summary.recipeAvailable, true);
  assert.equal(summary.workspaceRecipeRunId, 'rr-42');
  assert.equal(summary.diffAvailable, true);
  assert.equal(summary.decisionDiffValue, '+5 -2');
  assert.equal(summary.focusedArtifactPath, 'changes.diff');
});
