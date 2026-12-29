import assert from 'node:assert/strict';
import test from 'node:test';

import {
  type EvalRunDisplay,
  type FamilyChangeLedgerEntry,
  isEvalCandidateRun,
  type Run,
  type RunFamilyReadinessSummary,
  type RunProjectAnalyticsSummary,
} from '@farmslot/protocol';

import { colors } from '../../styles/theme-tokens.js';

import {
  canCompareRuns,
  collectRunEvidenceArtifacts,
  collectRunInteractivePacketArtifacts,
  eligibilityColor,
  eligibilityLabel,
  familyCompletionColor,
  familyCompletionLabel,
  familyLedgerTurnLabel,
  flowColor,
  formatCompletionPercent,
  formatEngineIdentifier,
  isCIWatchWorkerFixActive,
  isReviewStepOnlyFailure,
  isSameFamilyComparisonPair,
  pickComparisonPartner,
  pickFamilyComparePair,
  prLinkForRun,
  resolveReviewStepEngine,
  resolveRunEngine,
  routeForRun,
  runChainedModeDrift,
  runDisplayColor,
  runDisplayLabel,
  runDisplayTitle,
  runModeDiffersFromDefault,
  runModeLabel,
  runStatusColor,
  runTemplateFileName,
  sortProjectAnalyticsForDisplay,
  stepNodeDurationLabel,
  summarizeEligibilityReasons,
  variantNamesOtherEngine,
} from './run-utils.js';

test('retained output exposes nested files independently of a skipped completion step', () => {
  const run = makeRun({ status: 'blocked', steps: [{ name: 'complete', status: 'skipped' }] });
  run.output = {
    workerFinished: true,
    capturedAt: new Date().toISOString(),
    manifestDigest: 'digest',
    reportPath: 'artifacts/report.md',
    artifactManifest: [
      { path: 'artifacts/report.md', purpose: 'report' },
      { path: 'artifacts/case-one/trace.json', purpose: 'trace' },
      { path: 'artifacts/case-two/trace.json', purpose: 'trace' },
    ],
  };
  assert.deepEqual(
    collectRunEvidenceArtifacts(run).map((artifact) => artifact.path),
    ['artifacts/report.md', 'artifacts/case-one/trace.json', 'artifacts/case-two/trace.json'],
  );
  run.status = 'done';
  run.output.artifactManifest.push({ path: 'artifacts/proof.webm', purpose: 'video' });
  run.steps = [
    {
      name: 'complete',
      status: 'done',
      outputs: {
        artifacts: run.output.artifactManifest.map((artifact) =>
          artifact.path === 'artifacts/proof.webm'
            ? { ...artifact, maxFps: 30, sizeBytes: 100, sha256: 'video-hash' }
            : artifact,
        ),
      },
    },
  ];
  assert.equal(
    collectRunEvidenceArtifacts(run).length,
    4,
    'completion must not duplicate retained files from monitor',
  );
  const video = collectRunEvidenceArtifacts(run).find(
    (artifact) => artifact.path === 'artifacts/proof.webm',
  );
  assert.equal(video?.maxFps, 30);
  assert.equal(video?.sizeBytes, 100);
  assert.equal(video?.sha256, 'video-hash');
});

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: overrides.id ?? 'run-1',
    familyId: overrides.familyId ?? 'family-1',
    parentRunId: overrides.parentRunId ?? null,
    familyRootTicketOrPr: overrides.familyRootTicketOrPr ?? 'PROJ-1',
    lane: overrides.lane ?? 'production',
    variant: overrides.variant ?? null,
    flowType: overrides.flowType ?? 'fix-bug',
    mode: overrides.mode ?? 'interactive',
    status: overrides.status ?? 'monitoring',
    project: overrides.project ?? 'example-mobile-farm',
    ticketOrPr: overrides.ticketOrPr ?? 'PROJ-1',
    app: overrides.app,
    slotId: overrides.slotId ?? null,
    branch: overrides.branch ?? null,
    completionPolicy: overrides.completionPolicy,
    startRef: overrides.startRef,
    taskFile: overrides.taskFile ?? null,
    activeTaskFile: overrides.activeTaskFile,
    prNumber: overrides.prNumber,
    steps: overrides.steps ?? [],
    decisions: overrides.decisions ?? [],
    metrics: overrides.metrics ?? {
      nudgeCount: 0,
      model: null,
      runner: null,
      runnerSessionId: null,
      runnerSessionPath: null,
    },
    createdAt: overrides.createdAt ?? '2026-04-15T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-04-15T00:00:00.000Z',
    ticketData: overrides.ticketData,
    grade: overrides.grade,
    humanGrade: overrides.humanGrade,
    links: overrides.links,
    summary: overrides.summary,
    reviewTier: overrides.reviewTier,
    completedAt: overrides.completedAt,
    error: overrides.error,
    monitorState: overrides.monitorState,
    engineState: overrides.engineState,
    agentContexts: overrides.agentContexts,
  };
}

test('routeForRun always opens run detail, including terminal family runs', () => {
  assert.equal(routeForRun(makeRun({ id: 'active-run', status: 'monitoring' })), 'run/active-run');
  assert.equal(routeForRun(makeRun({ id: 'done-run', status: 'done' })), 'run/done-run');
  assert.equal(routeForRun(makeRun({ id: 'failed-run', status: 'failed' })), 'run/failed-run');
});

test('collectRunInteractivePacketArtifacts merges same-path metadata before filtering', () => {
  const artifacts = collectRunInteractivePacketArtifacts(
    makeRun({
      decisions: [
        {
          id: 'gate-1',
          type: 'engine_human_gate',
          title: 'Ready',
          description: 'Ready',
          createdAt: '2026-04-15T00:00:00.000Z',
          actions: [],
          payload: {
            kind: 'no-change',
            disposition: 'fixed',
            artifactManifest: [{ path: 'artifacts/operator.json', purpose: 'other' }],
          },
        },
      ],
      steps: [
        {
          name: 'complete',
          status: 'done',
          outputs: {
            artifacts: [
              {
                path: 'artifacts/operator.json',
                purpose: 'other',
                type: 'interactive-packet',
                mimeType: 'application/vnd.farmslot.operator-packet+json',
              },
            ],
          },
        },
      ],
    }),
  );

  assert.deepEqual(artifacts, [
    {
      path: 'artifacts/operator.json',
      purpose: 'other',
      type: 'interactive-packet',
      mimeType: 'application/vnd.farmslot.operator-packet+json',
    },
  ]);
});

function makeLedgerEntry(
  overrides: Partial<FamilyChangeLedgerEntry> = {},
): FamilyChangeLedgerEntry {
  return {
    runId: overrides.runId ?? 'run-1',
    familyId: overrides.familyId ?? 'family-1',
    parentRunId: overrides.parentRunId ?? null,
    familyRootTicketOrPr: overrides.familyRootTicketOrPr ?? 'PROJ-1',
    lane: overrides.lane ?? 'production',
    variant: overrides.variant ?? null,
    flowType: overrides.flowType ?? 'fix-bug',
    project: overrides.project ?? 'example-mobile-farm',
    ticketOrPr: overrides.ticketOrPr ?? 'PROJ-1',
    branch: overrides.branch ?? null,
    prNumber: overrides.prNumber ?? null,
    createdAt: overrides.createdAt ?? '2026-04-15T00:00:00.000Z',
    changeKind: overrides.changeKind ?? 'none',
    contributionDiff: overrides.contributionDiff ?? {
      source: 'unavailable',
      available: false,
      files: 0,
      additions: 0,
      deletions: 0,
      kind: 'contribution',
    },
    inputDiff: overrides.inputDiff,
    legacyDiffFallback: overrides.legacyDiffFallback,
    inputCommit: overrides.inputCommit,
    reviewSignals: overrides.reviewSignals,
    artifactFootprint: overrides.artifactFootprint ?? {
      count: 0,
      bytes: 0,
      byPurpose: [],
      bySource: [],
      byExtension: [],
    },
    taskInputArtifacts: overrides.taskInputArtifacts ?? [],
    missingData: overrides.missingData ?? [],
  };
}

test('canCompareRuns requires same family', () => {
  assert.equal(
    canCompareRuns(makeRun({ familyId: 'fam-a' }), makeRun({ familyId: 'fam-a' })),
    true,
  );
  assert.equal(
    canCompareRuns(makeRun({ familyId: 'fam-a' }), makeRun({ familyId: 'fam-b' })),
    false,
  );
});

test('runStatusColor differentiates cancelled runs from failed runs', () => {
  assert.equal(runStatusColor('failed'), colors.statusFail);
  assert.equal(runStatusColor('cancelled'), colors.statusWarn);
});

test('collectRunEvidenceArtifacts normalizes complete-step artifacts for replay evidence', () => {
  const artifacts = collectRunEvidenceArtifacts(
    makeRun({
      id: 'run-replay',
      familyId: 'family-replay',
      steps: [
        {
          name: 'complete',
          status: 'done',
          outputs: {
            artifacts: [
              { path: 'artifacts/report.md', purpose: 'report', sizeBytes: 123 },
              { path: 'artifacts/after.mp4', sizeBytes: 456 },
              { path: 'artifacts/after.mp4', sizeBytes: 456 },
              { path: '' },
              { noPath: true },
            ],
          },
        },
      ],
    }),
  );

  assert.deepEqual(
    artifacts.map((artifact) => ({
      runId: artifact.runId,
      familyId: artifact.familyId,
      stepName: artifact.stepName,
      path: artifact.path,
      purpose: artifact.purpose,
      source: artifact.source,
      sizeBytes: artifact.sizeBytes,
    })),
    [
      {
        runId: 'run-replay',
        familyId: 'family-replay',
        stepName: 'complete',
        path: 'artifacts/report.md',
        purpose: 'report',
        source: 'step-output',
        sizeBytes: 123,
      },
      {
        runId: 'run-replay',
        familyId: 'family-replay',
        stepName: 'complete',
        path: 'artifacts/after.mp4',
        purpose: 'video-after',
        source: 'step-output',
        sizeBytes: 456,
      },
    ],
  );
});

test('collectRunEvidenceArtifacts prefers curated package evidence and drops runtime internals', () => {
  const artifacts = collectRunEvidenceArtifacts(
    makeRun({
      id: 'run-package',
      familyId: 'family-package',
      decisions: [
        {
          id: 'gate-1',
          type: 'engine_human_gate',
          title: 'Ready',
          description: 'Ready',
          createdAt: '2026-04-15T00:00:00.000Z',
          actions: [],
          payload: {
            kind: 'ready',
            prPackage: {
              evidenceManifest: [
                { path: 'artifacts/recipe-run/after.png', purpose: 'screenshot', sizeBytes: 456 },
              ],
            },
          } as unknown as Run['decisions'][number]['payload'],
        },
      ],
      steps: [
        {
          name: 'complete',
          status: 'done',
          outputs: {
            artifacts: [
              { path: 'artifacts/report.md', purpose: 'report', sizeBytes: 123 },
              { path: 'artifacts/recipe-run/after.png', purpose: 'screenshot', sizeBytes: 456 },
              { path: 'artifacts/recipe-run/debug.png', purpose: 'screenshot', sizeBytes: 789 },
              { path: 'artifacts/harness-launch/debug.png', purpose: 'screenshot' },
              { path: 'artifacts/runtime-launch/chrome-profile/Local State', purpose: 'other' },
              {
                path: 'artifacts/runtime-relaunch/chrome-profile/cache.png',
                purpose: 'screenshot',
              },
              { path: 'artifacts/runner-blockers/review-launch.txt', purpose: 'other' },
            ],
          },
        },
      ],
    }),
  );

  assert.deepEqual(
    artifacts.map((artifact) => ({
      path: artifact.path,
      purpose: artifact.purpose,
      stepName: artifact.stepName,
      source: artifact.source,
    })),
    [
      {
        path: 'artifacts/recipe-run/after.png',
        purpose: 'screenshot',
        stepName: 'publish-gate',
        source: 'task-artifact',
      },
      {
        path: 'artifacts/report.md',
        purpose: 'report',
        stepName: 'complete',
        source: 'step-output',
      },
    ],
  );
});

test('runModeLabel and runModeDiffersFromDefault surface mode for all flows', () => {
  assert.equal(runModeLabel(makeRun({ flowType: 'dev', mode: 'interactive' })), 'interactive');
  assert.equal(
    runModeLabel(makeRun({ flowType: 'pr-complete', mode: 'interactive' })),
    'interactive',
  );
  assert.equal(
    runModeDiffersFromDefault(makeRun({ flowType: 'pr-complete', mode: 'interactive' })),
    true,
  );
  assert.equal(
    runModeDiffersFromDefault(makeRun({ flowType: 'pr-complete', mode: 'autonomous' })),
    false,
  );
  assert.equal(
    runChainedModeDrift(
      makeRun({ flowType: 'pr-complete', mode: 'interactive', parentRunId: 'parent-1' }),
    ),
    false,
  );
  assert.equal(
    runChainedModeDrift(makeRun({ flowType: 'dev', mode: 'autonomous', parentRunId: null })),
    false,
  );
  assert.equal(
    runChainedModeDrift(
      makeRun({
        flowType: 'dev',
        mode: 'autonomous',
        parentRunId: 'parent-1',
        lane: 'comparison',
      }),
    ),
    false,
    'comparison siblings are intentionally autonomous — not mode drift',
  );
  assert.equal(
    runChainedModeDrift(
      makeRun({ flowType: 'dev', mode: 'autonomous', parentRunId: 'parent-1', lane: 'production' }),
    ),
    true,
  );
  assert.equal(
    runDisplayTitle(makeRun({ flowType: 'pr-complete', mode: 'autonomous' })),
    'pr-complete · autonomous',
  );
});

test('CI-watch follow-ups do not warn about an inherited execution mode', () => {
  for (const flowType of ['pr-complete', 'update-branch'] as const) {
    for (const mode of ['autonomous', 'interactive', 'validation'] as const) {
      assert.equal(
        runChainedModeDrift(makeRun({ flowType, mode, parentRunId: 'parent-1' })),
        false,
        `${flowType} inherits ${mode} rather than its standalone default`,
      );
    }
  }
});

test('runTemplateFileName reads write-task outputs', () => {
  const run = makeRun({
    steps: [
      {
        name: 'write-task',
        status: 'done',
        outputs: { templateName: 'pr-complete-interactive.md' },
      },
    ],
  });
  assert.equal(runTemplateFileName(run), 'pr-complete-interactive.md');
});

test('eval candidate runs display as eval with their carrier flow', () => {
  const evalRun = makeRun({
    flowType: 'dev',
    lane: 'comparison',
    ticketOrPr: 'EVAL-1234',
    completionPolicy: 'artifact-only',
    engineState: {
      evalExperiment: {
        experimentId: 'experiment-1',
        experimentKey: 'key-1',
        experimentManifestPath: '/tmp/experiment.json',
        packagePath: '/tmp/candidate.json',
        candidateStrategyFingerprint: 'fingerprint',
        trialId: 'trial-1',
      },
    },
  });
  assert.equal(isEvalCandidateRun(evalRun), true);
  assert.equal(runDisplayLabel(evalRun), 'EVAL · DEV');
  assert.equal(runDisplayTitle(evalRun), 'Eval Candidate · dev carrier · artifact-only');
  const qaEvalRun = { ...evalRun, flowType: 'qa' as const };
  assert.equal(runDisplayLabel(qaEvalRun), 'EVAL · QA');
  assert.equal(runDisplayTitle(qaEvalRun), 'Eval Candidate · qa carrier · artifact-only');

  // List rows carry only the display metadata; a full run also names its blind inputs.
  const display = {
    caseId: 'case-1',
    caseLabel: 'acme/app#1',
    sourceKind: 'merged-pr' as const,
    armLibraries: [],
    blind: true,
    taskSummary: 'Task',
  };
  const shown = (flowType: 'dev' | 'qa', evalDisplay: EvalRunDisplay) => {
    const row = { ...evalRun, flowType, engineState: { evalExperiment: { display: evalDisplay } } };
    return [runDisplayLabel(row), runDisplayTitle(row), runDisplayColor(row)];
  };
  assert.deepEqual(
    shown('dev', {
      ...display,
      reviewRange: { baseCommit: 'a'.repeat(40), headCommit: 'b'.repeat(40) },
    }),
    ['EVAL · REVIEW', 'Eval Candidate · review trial · artifact-only', '#06b6d4'],
  );
  assert.deepEqual(shown('qa', display), [
    'EVAL · QA',
    'Eval Candidate · qa carrier · artifact-only',
    '#14b8a6',
  ]);
  assert.deepEqual(shown('qa', { ...display, blind: false }), shown('qa', display));
  assert.equal(shown('dev', display)[0], 'EVAL · DEV');
  assert.equal(runDisplayColor(evalRun), flowColor('dev'));
  assert.equal(runDisplayColor({ ...evalRun, flowType: 'fix-bug' }), flowColor('fix-bug'));
  assert.equal(
    runDisplayLabel(makeRun({ flowType: 'dev', lane: 'production', ticketOrPr: 'PROJ-1' })),
    'DEV',
  );
});

test('resolveRunEngine prefers metrics and falls back to find-slot outputs', () => {
  assert.deepEqual(
    resolveRunEngine(
      makeRun({
        metrics: { nudgeCount: 0, runner: 'grok', model: 'grok-composer-2.5-fast' },
      }),
    ),
    { runner: 'grok', model: 'grok-composer-2.5-fast' },
  );
  assert.deepEqual(
    resolveRunEngine(
      makeRun({
        metrics: { nudgeCount: 0, runner: '', model: '' },
        steps: [
          {
            name: 'find-slot',
            status: 'done',
            outputs: { runner: 'grok', model: 'grok-composer-2.5-fast' },
          },
        ],
      }),
    ),
    { runner: 'grok', model: 'grok-composer-2.5-fast' },
  );
});

test('isCIWatchWorkerFixActive only trusts explicit ci-watch phase state', () => {
  assert.equal(isCIWatchWorkerFixActive('fixing', true), true);
  assert.equal(isCIWatchWorkerFixActive('waiting_for_worker', true), true);
  assert.equal(isCIWatchWorkerFixActive('polling', true), false);
  assert.equal(isCIWatchWorkerFixActive('fixing', false), false);
  assert.equal(isCIWatchWorkerFixActive(undefined, true), false);
});

test('prLinkForRun derives the PR when run links are missing', () => {
  assert.deepEqual(
    prLinkForRun(
      makeRun({
        flowType: 'review-pr',
        ticketOrPr: 'example-org/example-mobile#29655',
        links: undefined,
      }),
    ),
    {
      label: 'PR',
      url: 'https://github.com/example-org/example-mobile/pull/29655',
      ref: 'example-org/example-mobile#29655',
    },
  );
});

test('prLinkForRun only derives review-pr links', () => {
  assert.equal(
    prLinkForRun(
      makeRun({
        flowType: 'fix-bug',
        ticketOrPr: 'PROJ-1234',
        links: [{ label: 'PR', url: 'https://github.com/example-org/example-mobile/pull/29655' }],
      }),
    ),
    null,
  );
});

test('familyLedgerTurnLabel describes operator turns from ledger provenance', () => {
  assert.equal(
    familyLedgerTurnLabel(
      makeLedgerEntry({
        contributionDiff: {
          source: 'artifact',
          available: true,
          files: 1,
          additions: 2,
          deletions: 0,
          kind: 'contribution',
          artifactPath: 'artifacts/diff-stat.json',
        },
      }),
    ),
    'Produced code delta',
  );
  assert.equal(
    familyLedgerTurnLabel(
      makeLedgerEntry({
        flowType: 'review-pr',
        inputDiff: {
          source: 'artifact',
          available: true,
          files: 1,
          additions: 3,
          deletions: 1,
          kind: 'review-input',
          artifactPath: 'inputs/diff-stat.json',
        },
      }),
    ),
    'Reviewed PR input',
  );
  assert.equal(
    familyLedgerTurnLabel(
      makeLedgerEntry({
        flowType: 'review-pr',
        inputDiff: {
          source: 'unavailable',
          available: false,
          files: 0,
          additions: 0,
          deletions: 0,
          kind: 'review-input',
          missingReason: 'capture-failed',
        },
      }),
    ),
    'Missing reviewed input',
  );
  assert.equal(
    familyLedgerTurnLabel(
      makeLedgerEntry({
        flowType: 'pr-complete',
        contributionDiff: {
          source: 'artifact',
          available: true,
          files: 1,
          additions: 1,
          deletions: 1,
          kind: 'contribution',
          artifactPath: 'artifacts/diff-stat.json',
        },
      }),
    ),
    'Follow-up code delta',
  );
  assert.equal(familyLedgerTurnLabel(makeLedgerEntry({ changeKind: 'legacy' })), 'Legacy diff');
});

test('pickFamilyComparePair prefers the newest comparison runs with distinct variants', () => {
  const pair = pickFamilyComparePair([
    makeRun({
      id: 'family-a',
      familyId: 'family-a',
      lane: 'production',
      createdAt: '2026-04-15T08:00:00.000Z',
    }),
    makeRun({
      id: 'cmp-1',
      familyId: 'family-a',
      parentRunId: 'family-a',
      lane: 'comparison',
      variant: 'claude',
      createdAt: '2026-04-15T11:00:00.000Z',
    }),
    makeRun({
      id: 'cmp-2',
      familyId: 'family-a',
      parentRunId: 'family-a',
      lane: 'comparison',
      variant: 'claude',
      createdAt: '2026-04-15T12:00:00.000Z',
    }),
    makeRun({
      id: 'cmp-3',
      familyId: 'family-a',
      parentRunId: 'family-a',
      lane: 'comparison',
      variant: 'codex',
      createdAt: '2026-04-15T10:00:00.000Z',
    }),
  ]);
  assert.deepEqual(
    pair?.map((run) => run.id),
    ['cmp-2', 'cmp-3'],
  );
});

test('pickComparisonPartner returns the preferred sibling for a comparison run', () => {
  const current = makeRun({
    id: 'cmp-2',
    familyId: 'family-a',
    parentRunId: 'family-a',
    lane: 'comparison',
    variant: 'claude',
    createdAt: '2026-04-15T12:00:00.000Z',
  });
  const partner = pickComparisonPartner(current, [
    makeRun({
      id: 'cmp-1',
      familyId: 'family-a',
      parentRunId: 'family-a',
      lane: 'comparison',
      variant: 'claude',
      createdAt: '2026-04-15T11:00:00.000Z',
    }),
    makeRun({
      id: 'cmp-3',
      familyId: 'family-a',
      parentRunId: 'family-a',
      lane: 'comparison',
      variant: 'codex',
      createdAt: '2026-04-15T10:00:00.000Z',
    }),
  ]);
  assert.equal(partner?.id, 'cmp-3');
  assert.equal(pickComparisonPartner(makeRun({ lane: 'production' }), [current]), null);
});

test('isSameFamilyComparisonPair only accepts comparison candidates within the same family', () => {
  const baseline = makeRun({ id: 'baseline-run', familyId: 'family-a', lane: 'production' });
  const replay = makeRun({
    id: 'replay-run',
    familyId: 'family-a',
    lane: 'comparison',
    parentRunId: baseline.id,
  });
  assert.equal(isSameFamilyComparisonPair(baseline, replay), false);
  assert.equal(
    isSameFamilyComparisonPair(
      makeRun({ id: 'cmp-a', familyId: 'family-a', lane: 'comparison', variant: 'a' }),
      makeRun({ id: 'cmp-b', familyId: 'family-a', lane: 'comparison', variant: 'b' }),
    ),
    true,
  );
  assert.equal(
    isSameFamilyComparisonPair(
      makeRun({ id: 'cmp-a', familyId: 'family-a', lane: 'comparison', variant: 'a' }),
      makeRun({ id: 'cmp-b', familyId: 'family-b', lane: 'comparison', variant: 'b' }),
    ),
    false,
  );
});

test('readiness helpers format completion and eligibility badges', () => {
  assert.equal(formatCompletionPercent(49.5), '50%');
  assert.equal(formatCompletionPercent(150), '100%');
  assert.equal(formatCompletionPercent(Number.NaN), '0%');
  assert.equal(
    familyCompletionLabel({ completionState: 'active', completionPercent: 50 }),
    'active 50%',
  );
  assert.notEqual(familyCompletionColor('complete'), familyCompletionColor('failed'));
  assert.equal(eligibilityLabel('eligible'), 'learning eligible');
  assert.equal(eligibilityLabel('blocked'), 'learning blocked');
  assert.equal(eligibilityLabel('unknown'), 'learning unknown');
  assert.notEqual(eligibilityColor('blocked'), eligibilityColor('unknown'));
});

test('summarizeEligibilityReasons combines concrete blockers and missing signals', () => {
  const summary: RunFamilyReadinessSummary = {
    familyId: 'family-1',
    familyRootTicketOrPr: 'PROJ-1',
    project: 'mobile',
    latestRunId: 'run-1',
    latestRunAt: '2026-05-04T10:00:00.000Z',
    runCount: 1,
    terminalRunCount: 1,
    activeRunCount: 0,
    failedRunCount: 0,
    completionPercent: 100,
    completionState: 'complete',
    eligibility: {
      state: 'unknown',
      reasons: ['pending-decisions'],
      missingSignals: ['missing-evidence-signal', 'missing-learnings-signal'],
    },
  };

  assert.equal(
    summarizeEligibilityReasons(summary),
    'pending-decisions, missing-evidence-signal, missing-learnings-signal',
  );
  assert.equal(
    summarizeEligibilityReasons({
      ...summary,
      eligibility: { state: 'eligible', reasons: [], missingSignals: [] },
    }),
    'ready',
  );
});

test('sortProjectAnalyticsForDisplay orders newest projects first then by name', () => {
  const projects: RunProjectAnalyticsSummary[] = [
    {
      project: 'zeta',
      familyCount: 1,
      runCount: 1,
      activeFamilyCount: 0,
      completedFamilyCount: 1,
      eligibleFamilyCount: 0,
      blockedFamilyCount: 0,
      unknownFamilyCount: 1,
      latestRunAt: '2026-05-04T10:00:00.000Z',
    },
    {
      project: 'alpha',
      familyCount: 1,
      runCount: 1,
      activeFamilyCount: 0,
      completedFamilyCount: 1,
      eligibleFamilyCount: 0,
      blockedFamilyCount: 0,
      unknownFamilyCount: 1,
      latestRunAt: '2026-05-04T10:00:00.000Z',
    },
    {
      project: 'latest',
      familyCount: 1,
      runCount: 1,
      activeFamilyCount: 1,
      completedFamilyCount: 0,
      eligibleFamilyCount: 0,
      blockedFamilyCount: 1,
      unknownFamilyCount: 0,
      latestRunAt: '2026-05-04T12:00:00.000Z',
    },
  ];

  assert.deepEqual(
    sortProjectAnalyticsForDisplay(projects).map((project) => project.project),
    ['latest', 'alpha', 'zeta'],
  );
});

test('a pipeline node shows queue and execution only when the step queued', () => {
  const run = {
    createdAt: '2026-10-07T10:00:00.000Z',
    steps: [{ name: 'find-slot', status: 'done' }],
  } as unknown as Run;
  assert.equal(
    stepNodeDurationLabel(run, {
      name: 'prepare',
      status: 'done',
      durationMs: 432_000,
      queuedMs: 120_000,
    }),
    'q 2m 0s · 5m 12s',
  );
  assert.equal(
    stepNodeDurationLabel(run, { name: 'prepare', status: 'done', durationMs: 312_000 }),
    '5m 12s',
  );
});

test('family ledger badge names unavailable capture rather than claiming no code change', () => {
  assert.match(
    familyLedgerTurnLabel(
      makeLedgerEntry({
        contributionDiff: {
          source: 'unavailable',
          available: false,
          files: 0,
          additions: 0,
          deletions: 0,
          missingReason: 'missing-branch',
          kind: 'contribution',
        },
      }),
    ),
    /not captured: missing-branch/,
  );
});

test('a lane tag warns only when it names a runner or model other than the dispatched one', () => {
  // TAT-4145's lanes, each dispatched exactly the engine it names.
  assert.equal(variantNamesOtherEngine('opus', { runner: 'claude', model: 'opus' }), false);
  assert.equal(variantNamesOtherEngine('grok', { runner: 'grok', model: 'grok-4.7' }), false);
  assert.equal(variantNamesOtherEngine('luna-6', { runner: 'codex', model: 'gpt-6-luna' }), false);
  // A real mismatch: the opus lane ran on codex.
  assert.equal(variantNamesOtherEngine('opus', { runner: 'codex', model: 'gpt-6-luna' }), true);
  // The runner matches but the tag names another model.
  assert.equal(variantNamesOtherEngine('claude-sonnet', { runner: 'claude', model: 'opus' }), true);
  // A tag that names no engine never warns.
  assert.equal(variantNamesOtherEngine('baseline', { runner: 'claude', model: 'opus' }), false);
  // With the model unknown, only another runner's name warns.
  assert.equal(variantNamesOtherEngine('claude-opus', { runner: 'claude', model: null }), false);
  assert.equal(variantNamesOtherEngine('codex-luna', { runner: 'claude', model: null }), true);
});

test('isReviewStepOnlyFailure and resolveReviewStepEngine distinguish reviewer failures from worker failures', () => {
  const reviewFailed = makeRun({
    status: 'review-failed',
    metrics: { nudgeCount: 0, runner: 'claude', model: 'opus', disposition: 'fixed' },
    steps: [
      { name: 'dispatch', status: 'done' },
      { name: 'monitor', status: 'done' },
      {
        name: 'review',
        status: 'failed',
        inputs: { reviewSelection: { runner: 'codex', model: 'gpt-6.2-sol' } },
      },
    ],
  });
  assert.equal(isReviewStepOnlyFailure(reviewFailed), true);
  assert.equal(formatEngineIdentifier(resolveReviewStepEngine(reviewFailed)), 'codex/gpt-6.2-sol');

  assert.equal(
    isReviewStepOnlyFailure(makeRun({ ...reviewFailed, status: 'failed' })),
    true,
    'terminal failed run after monitor done and review failed is a review-only failure',
  );
  assert.equal(
    isReviewStepOnlyFailure(
      makeRun({
        status: 'failed',
        steps: [
          { name: 'dispatch', status: 'done' },
          { name: 'monitor', status: 'failed' },
          { name: 'review', status: 'skipped' },
        ],
      }),
    ),
    false,
  );
  assert.equal(
    formatEngineIdentifier(
      resolveReviewStepEngine(
        makeRun({
          agentContexts: [
            {
              id: 'rev-1',
              role: 'review',
              label: 'Review',
              status: 'failed',
              runId: 'run-1',
              slotId: 'slot-1',
              runner: 'codex',
              model: 'gpt-6.2-sol',
            },
          ],
          steps: [{ name: 'review', status: 'failed' }],
        }),
      ),
    ),
    'codex/gpt-6.2-sol',
  );
  assert.equal(
    formatEngineIdentifier(
      resolveReviewStepEngine(
        makeRun({
          steps: [{ name: 'review', status: 'failed' }],
          engineState: {
            publishGate: {
              reviewSequence: [
                { runner: 'codex', model: 'gpt-6.2-sol', effort: null, mode: 'cold' },
              ],
            },
          },
        }),
      ),
    ),
    'codex/gpt-6.2-sol',
  );

  // Replay switched reviewer to codex/gpt-6.2-sol and failed preflight before upsertAgentContext:
  // must prefer the failed review step's own reviewSelection over a stale historical context.
  assert.equal(
    formatEngineIdentifier(
      resolveReviewStepEngine(
        makeRun({
          agentContexts: [
            {
              id: 'rev-prior',
              role: 'review',
              label: 'Review',
              status: 'failed',
              runId: 'run-1',
              slotId: 'slot-1',
              runner: 'claude',
              model: 'opus',
              startedAt: '2026-12-01T10:00:00.000Z',
            },
          ],
          steps: [
            {
              name: 'review',
              status: 'failed',
              startedAt: '2026-12-01T10:15:00.000Z',
              inputs: { reviewSelection: { runner: 'codex', model: 'gpt-6.2-sol' } },
            },
          ],
        }),
      ),
    ),
    'codex/gpt-6.2-sol',
  );

  // Replay without reviewSelection that failed preflight before creating a context must NOT
  // falsely attribute the failure to a stale historical reviewer context from an earlier attempt.
  assert.equal(
    formatEngineIdentifier(
      resolveReviewStepEngine(
        makeRun({
          agentContexts: [
            {
              id: 'rev-prior',
              role: 'review',
              label: 'Review',
              status: 'failed',
              runId: 'run-1',
              slotId: 'slot-1',
              runner: 'claude',
              model: 'opus',
              startedAt: '2026-12-01T10:00:00.000Z',
              updatedAt: '2026-12-01T10:01:00.000Z',
            },
          ],
          steps: [
            {
              name: 'review',
              status: 'failed',
              startedAt: '2026-12-01T10:15:00.000Z',
            },
          ],
        }),
      ),
    ),
    '',
  );

  // Gateway recovery resetting review.startedAt while reattaching an existing reviewer context
  // must preserve attribution via updatedAt >= review.startedAt or matching reviewerContextId.
  assert.equal(
    formatEngineIdentifier(
      resolveReviewStepEngine(
        makeRun({
          status: 'review-failed',
          agentContexts: [
            {
              id: 'rev-reattached',
              role: 'review',
              label: 'Review',
              status: 'failed',
              runId: 'run-1',
              slotId: 'slot-1',
              runner: 'codex',
              model: 'gpt-6.2-sol',
              startedAt: '2026-12-01T10:00:00.000Z',
              updatedAt: '2026-12-01T10:20:00.000Z',
            },
          ],
          steps: [
            {
              name: 'review',
              status: 'failed',
              startedAt: '2026-12-01T10:15:00.000Z',
            },
          ],
        }),
      ),
    ),
    'codex/gpt-6.2-sol',
  );

  // Publication-gate review-failed must attribute to the failed gate reviewer rather than
  // the earlier completed pipeline review step.
  assert.equal(
    formatEngineIdentifier(
      resolveReviewStepEngine(
        makeRun({
          status: 'review-failed',
          agentContexts: [
            {
              id: 'rev-pipeline',
              role: 'review',
              label: 'Pipeline Review',
              status: 'complete',
              runId: 'run-1',
              slotId: 'slot-1',
              runner: 'claude',
              model: 'opus',
              startedAt: '2026-12-01T10:00:00.000Z',
              completedAt: '2026-12-01T10:05:00.000Z',
            },
            {
              id: 'rev-gate',
              role: 'review',
              label: 'Gate Review',
              status: 'failed',
              runId: 'run-1',
              slotId: 'slot-1',
              runner: 'codex',
              model: 'gpt-6.2-sol',
              startedAt: '2026-12-01T10:12:00.000Z',
              updatedAt: '2026-12-01T10:13:00.000Z',
            },
          ],
          steps: [
            { name: 'dispatch', status: 'done' },
            { name: 'monitor', status: 'done' },
            {
              name: 'review',
              status: 'done',
              completedAt: '2026-12-01T10:05:00.000Z',
              outputs: { runner: 'claude', model: 'opus' },
            },
            {
              name: 'human-gate',
              status: 'running',
              startedAt: '2026-12-01T10:10:00.000Z',
            },
          ],
        }),
      ),
    ),
    'codex/gpt-6.2-sol',
  );

  // Historical human-gate review receipts older than the current gate attempt must be excluded
  // (omit reviewer label rather than blaming an older round's failed review).
  assert.equal(
    formatEngineIdentifier(
      resolveReviewStepEngine(
        makeRun({
          status: 'review-failed',
          steps: [
            { name: 'dispatch', status: 'done' },
            { name: 'monitor', status: 'done' },
            {
              name: 'review',
              status: 'done',
              completedAt: '2026-12-01T10:05:00.000Z',
              outputs: { runner: 'claude', model: 'opus' },
            },
            {
              name: 'human-gate',
              status: 'running',
              startedAt: '2026-12-01T10:20:00.000Z',
            },
          ],
          engineState: {
            publishGate: {
              reviews: [
                {
                  id: 'gate-old',
                  source: 'human-gate',
                  runner: 'claude',
                  model: 'sonnet',
                  mode: 'cold',
                  loopNumber: 1,
                  verdict: 'failed',
                  unresolvedCount: 0,
                  startedAt: '2026-12-01T10:06:00.000Z',
                  completedAt: '2026-12-01T10:08:00.000Z',
                },
              ],
            },
          },
        }),
      ),
    ),
    '',
  );

  // Current-attempt dispatch gate receipts are attributed while pipeline receipts are excluded.
  assert.equal(
    formatEngineIdentifier(
      resolveReviewStepEngine(
        makeRun({
          status: 'review-failed',
          steps: [
            { name: 'dispatch', status: 'done' },
            { name: 'monitor', status: 'done' },
            {
              name: 'review',
              status: 'done',
              completedAt: '2026-12-01T10:05:00.000Z',
              outputs: { runner: 'claude', model: 'opus' },
            },
            {
              name: 'human-gate',
              status: 'running',
              startedAt: '2026-12-01T10:20:00.000Z',
            },
          ],
          engineState: {
            publishGate: {
              reviews: [
                {
                  id: 'pipeline-rev',
                  source: 'pipeline',
                  runner: 'claude',
                  model: 'opus',
                  mode: 'cold',
                  loopNumber: 1,
                  verdict: 'pass',
                  unresolvedCount: 0,
                  startedAt: '2026-12-01T10:21:00.000Z',
                  completedAt: '2026-12-01T10:22:00.000Z',
                },
                {
                  id: 'dispatch-gate-rev',
                  source: 'dispatch',
                  runner: 'codex',
                  model: 'gpt-6.2-sol',
                  mode: 'cold',
                  loopNumber: 1,
                  verdict: 'failed',
                  unresolvedCount: 0,
                  startedAt: '2026-12-01T10:21:00.000Z',
                  completedAt: '2026-12-01T10:22:00.000Z',
                },
              ],
            },
          },
        }),
      ),
    ),
    'codex/gpt-6.2-sol',
  );
});
