import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });

import type {
  FamilyObservabilityArtifact,
  FamilyObservabilityRunSummary,
  RunDecision,
} from '@farmslot/protocol';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  onPress?: () => void;
  disabled?: boolean;
}

const capturedPressables: Array<{ onPress?: () => void; disabled?: boolean }> = [];

function primitive(tag: string) {
  return ({ children, testID, onPress, disabled }: PrimitiveProps) => {
    if (tag === 'button') {
      capturedPressables.push({ onPress, disabled });
    }
    return React.createElement(
      tag,
      {
        ...(testID ? { 'data-testid': testID } : null),
        ...(disabled ? { disabled: true } : null),
      },
      children,
    );
  };
}

mock.module('react-native', {
  namedExports: {
    Image: primitive('img'),
    Pressable: primitive('button'),
    ScrollView: primitive('div'),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: primitive('span'),
    View: primitive('div'),
  },
});

mock.module('../../../components/ArtifactCard', {
  namedExports: {
    ArtifactCard: ({ path }: { path: string }) =>
      React.createElement('div', { 'data-testid': 'artifact-card' }, path),
    ComparisonCard: ({ pair }: { pair: { before: { path: string }; after: { path: string } } }) =>
      React.createElement(
        'div',
        { 'data-testid': 'comparison-card' },
        `${pair.before.path}->${pair.after.path}`,
      ),
  },
});

mock.module('../../../components/BeforeAfterPreview', {
  namedExports: {
    BeforeAfterPreview: ({ title }: { title?: string }) =>
      React.createElement('div', { 'data-testid': 'before-after' }, title ?? 'compare'),
  },
});

mock.module('../../../components/EvidenceReviewWorkspace', {
  namedExports: {
    PairNavigation: ({ index, total }: { index: number; total: number }) =>
      React.createElement('div', { 'data-testid': 'pair-nav' }, `${index + 1}/${total}`),
  },
});

mock.module('../../../components/RunTitle', {
  namedExports: {
    RunTitle: ({ title }: { title: string }) =>
      React.createElement('span', { 'data-testid': 'run-title' }, title),
  },
});

mock.module('../../../components/TaskProgressPanel', {
  namedExports: {
    TaskProgressPanel: () =>
      React.createElement('div', { 'data-testid': 'task-progress-panel' }, 'task-progress'),
  },
});

mock.module('../../../components/view-state', {
  namedExports: {
    useViewChoice: () => [0, () => undefined],
  },
});

async function loadPanels() {
  return import('./family-workspace-panels');
}

function makeArtifact(
  path: string,
  overrides: Partial<FamilyObservabilityArtifact> = {},
): FamilyObservabilityArtifact {
  return {
    runId: 'run-123456',
    familyId: 'fam-abcdef',
    path,
    purpose: 'screenshot',
    sizeBytes: 2048,
    source: 'artifact-manifest',
    ...overrides,
  };
}

function makeDecision(overrides: Partial<RunDecision> = {}): RunDecision {
  return {
    id: overrides.id ?? 'dec-retro-1',
    type: overrides.type ?? 'retrospective',
    title: overrides.title ?? 'Run retrospective',
    description: overrides.description ?? 'Captured verification evidence',
    actions: overrides.actions ?? [],
    createdAt: overrides.createdAt ?? '2026-12-06T10:30:00.000Z',
    ...overrides,
  };
}

function makeRunSummary(): FamilyObservabilityRunSummary {
  return {
    runId: 'run-123456',
    familyId: 'fam-abcdef',
    flowType: 'dev',
    lane: 'production',
    status: 'reviewing',
    project: 'farmslot',
    ticketOrPr: '#2790 Wave 9B-2',
    branch: 'refactor/wave9b-companion-family-workspace',
    prNumber: 2790,
    summary: 'Decompose family workspace panels',
    createdAt: '2026-12-06T10:00:00.000Z',
    updatedAt: '2026-12-06T11:00:00.000Z',
    slotId: 'slot-1',
    workerReport: null,
    workerLearnings: null,
    recipeJson: null,
    recipeQualityArtifact: null,
    recipeQuality: { semantic: 'good', source: 'recipe-quality', reasoning: 'Clean visual proof' },
    diffStat: { available: true, files: 4, additions: 120, deletions: 40 },
    artifacts: [
      makeArtifact('changes.diff', { purpose: 'diff' }),
      makeArtifact('screen-before.png', { purpose: 'screenshot-before' }),
      makeArtifact('screen-after.png', { purpose: 'screenshot-after' }),
      makeArtifact('recipe/proof.json', { purpose: 'recipe-output' }),
    ],
    learnings: [],
    steps: [],
    acceptanceCriteria: [],
    ciChecks: [],
    review: { verdict: null, summary: null, issues: [] },
    familyScope: null,
    decisions: [
      makeDecision({ id: 'dec-review-1', type: 'review_posting', title: 'Review gate' }),
      makeDecision({ id: 'dec-retro-1', type: 'retrospective', title: 'Run retrospective' }),
    ],
    missingData: [],
  };
}

const noop = () => undefined;

test('family-workspace-panels barrel preserves all 33 original exports', async () => {
  const panels = await loadPanels();
  const helperExports = [
    'familyArtifactUrl',
    'summarizeFamilyRecipeEvidence',
    'recipeRunIdForVisualPair',
    'familyFocusedArtifactKindLabel',
    'shouldOpenFamilyFocusedArtifactAsDiff',
    'primaryLedgerDiffPath',
    'decisionPresentationForFamilyRun',
    'familyArtifactFromManifest',
    'hasRecipeArtifacts',
    'hasRecipeArtifactEntries',
    'recipeQualityColor',
    'artifactKindStyle',
    'workflowStateColor',
    'formatDateTime',
    'formatBytes',
  ] as const;
  const componentExports = [
    'FamilyWorkspaceCockpit',
    'FamilyCockpitTile',
    'FamilyCockpitAction',
    'FamilyFocusedArtifactCard',
    'FamilyBeforeAfterPriorityPanel',
    'FamilyComparePanel',
    'FamilyChangeLedgerPanel',
    'RetrospectiveCard',
    'RetroEvidencePreview',
    'RetroAction',
    'FamilyDecisionSignalsPanel',
    'FamilyRunWorkspaceCard',
    'RunCard',
    'FocusedRunRecipeQualityPanel',
    'FocusedRunEvidencePreview',
    'EvidenceGroupCard',
    'ArtifactCell',
    'Metric',
  ] as const;

  for (const name of helperExports) {
    assert.equal(typeof panels[name], 'function', `expected helper ${name} to be a function`);
  }
  for (const name of componentExports) {
    const exported = panels[name];
    const isReactComponent =
      typeof exported === 'function' ||
      (typeof exported === 'object' && exported !== null && '$$typeof' in exported);
    assert.ok(isReactComponent, `expected component ${name} to be a valid React component`);
  }
  assert.equal(helperExports.length + componentExports.length, 33);
});

test('extracted family workspace panels render key UI sections', async () => {
  const panels = await loadPanels();
  const run = makeRunSummary();
  const retroDecision = run.decisions![1];

  const cockpitHtml = renderToStaticMarkup(
    React.createElement(panels.FamilyWorkspaceCockpit, {
      selectedRun: run,
      readyDecisionId: null,
      reviewDecisionId: 'dec-review-1',
      retroDecisionId: 'dec-retro-1',
      evidenceCount: 4,
      visualPairCount: 1,
      ledgerEntryCount: 1,
      retrospectiveCount: 1,
      pendingRetrospectiveCount: 1,
      recipeArtifactCount: 2,
      recipeAvailable: true,
      recipeScopeLabel: 'current',
      diffValue: '+120 -40',
      onJumpFocus: noop,
      onJumpCompare: noop,
      onJumpLedger: noop,
      onJumpRetros: noop,
      onJumpEvidence: noop,
      onJumpRuns: noop,
      onOpenRun: noop,
      onOpenArtifacts: noop,
      onOpenRecipe: noop,
      onOpenDiff: noop,
      onOpenSlot: noop,
      onOpenPR: noop,
      onOpenTerminal: noop,
      onOpenDecision: noop,
    }),
  );
  assert.match(cockpitHtml, /Family cockpit/);
  assert.match(cockpitHtml, /#2790 Wave 9B-2/);

  const focusedCardHtml = renderToStaticMarkup(
    React.createElement(panels.FamilyRunWorkspaceCard, {
      run,
      activeRunId: run.runId,
      onFocusRun: noop,
      onOpenRun: noop,
      onOpenArtifacts: noop,
      onOpenArtifact: noop,
      gatewayUrl: 'http://127.0.0.1:4100',
      artifactAuthHeaders: {},
      recipeArtifactCount: 2,
      recipeAvailable: true,
      selectedFullRun: null,
      activeTaskProgress: null,
      fallbackTaskProgress: {
        title: 'Review progress',
        meta: 'Inspecting visual proof',
        percent: 75,
      },
      recipeRuns: [],
      onOpenVisual: noop,
      onOpenDocument: noop,
      onOpenDiffArtifact: noop,
      onOpenRecipe: noop,
      onOpenRecipeArtifact: noop,
      onOpenDiff: noop,
      onOpenTerminal: noop,
      onOpenSlot: noop,
      onOpenPR: noop,
      onOpenDecision: noop,
    }),
  );
  assert.match(focusedCardHtml, /task-progress/);
  assert.match(focusedCardHtml, /Run evidence/);
  assert.match(focusedCardHtml, /Recipe quality/);
  assert.match(focusedCardHtml, /Retrospective pending/);
  assert.match(focusedCardHtml, /Review \/ retro signals/);

  const runCardHtml = renderToStaticMarkup(
    React.createElement(panels.RunCard, {
      run,
      active: true,
      recipeEvidence: null,
      recipeArtifactCount: 2,
      recipeAvailable: true,
      gatewayUrl: 'http://127.0.0.1:4100',
      artifactAuthHeaders: {},
      onFocusRun: noop,
      onOpenRun: noop,
      onOpenArtifacts: noop,
      onOpenCompare: noop,
      onOpenRecipeCompare: noop,
      onOpenRecipe: noop,
      onOpenDiff: noop,
      onOpenDecision: noop,
      onOpenTerminal: noop,
      onOpenSlot: noop,
      onOpenPR: noop,
    }),
  );
  assert.match(runCardHtml, /Focused/);
  assert.match(runCardHtml, /#2790 Wave 9B-2/);

  const retroHtml = renderToStaticMarkup(
    React.createElement(panels.RetrospectiveCard, {
      run,
      decision: retroDecision,
      recipeEvidence: null,
      recipeArtifactCount: 2,
      recipeAvailable: true,
      gatewayUrl: 'http://127.0.0.1:4100',
      artifactAuthHeaders: {},
      onOpenVisual: noop,
      onOpenDocument: noop,
      onOpenDiffArtifact: noop,
      onOpenDecision: noop,
      onOpenRun: noop,
      onOpenArtifacts: noop,
      onOpenArtifact: noop,
      onOpenRecipe: noop,
      onOpenRecipeCompare: noop,
      onOpenDiff: noop,
      onOpenTerminal: noop,
      onOpenSlot: noop,
      onOpenPR: noop,
    }),
  );
  assert.match(retroHtml, /Run retrospective/);
  assert.match(retroHtml, /Retro gate/);
});

test('pure helpers retain classification, formatting, and tone behavior', async () => {
  const panels = await loadPanels();
  const run = makeRunSummary();
  assert.equal(panels.familyFocusedArtifactKindLabel('changes.diff'), 'diff');
  assert.equal(panels.shouldOpenFamilyFocusedArtifactAsDiff('changes.diff'), true);
  assert.equal(panels.shouldOpenFamilyFocusedArtifactAsDiff('notes.txt'), false);
  assert.equal(panels.hasRecipeArtifacts(run), true);
  assert.equal(panels.hasRecipeArtifactEntries([{ path: 'plain.png' }]), false);
  assert.notEqual(panels.recipeQualityColor('pass'), panels.recipeQualityColor('fail'));
  assert.notEqual(panels.workflowStateColor('complete'), panels.workflowStateColor('failed'));
  assert.equal(panels.formatBytes(1024), '1.0 KB');
  assert.match(
    panels.familyArtifactUrl('http://127.0.0.1:4100', run.artifacts[0]),
    /changes\.diff/,
  );
});

test('RetroEvidencePreview preserves raw manifest classification and press routing', async () => {
  const panels = await loadPanels();
  const run = makeRunSummary();
  const openedVisuals: string[] = [];
  const openedDocs: string[] = [];
  const openedDiffs: string[] = [];
  const openedArtifacts: string[] = [];

  capturedPressables.length = 0;
  const visualHtml = renderToStaticMarkup(
    React.createElement(panels.RetroEvidencePreview, {
      run,
      artifacts: [
        { path: 'evidence/step-1', purpose: 'evidence', type: 'screenshot' },
        { path: 'evidence/capture-2', purpose: 'evidence', mimeType: 'image/png' },
      ],
      gatewayUrl: 'http://127.0.0.1:4100',
      artifactAuthHeaders: {},
      onOpenVisual: (uri) => openedVisuals.push(uri),
      onOpenDocument: (artifact) => openedDocs.push(artifact.path),
      onOpenDiffArtifact: (artifact) => openedDiffs.push(artifact.path),
      onOpenArtifact: (path) => openedArtifacts.push(path),
      onOpenArtifacts: noop,
    }),
  );
  assert.match(visualHtml, /<img/);
  assert.doesNotMatch(visualHtml, />OTHER</);
  // Pressables: [0] "Open files", [1] step-1 tile, [2] capture-2 tile
  capturedPressables[1]?.onPress?.();
  capturedPressables[2]?.onPress?.();
  assert.equal(openedVisuals.length, 2);
  assert.match(openedVisuals[0], /step-1/);
  assert.match(openedVisuals[1], /capture-2/);
  assert.equal(openedArtifacts.length, 0);

  capturedPressables.length = 0;
  const nonVisualHtml = renderToStaticMarkup(
    React.createElement(panels.RetroEvidencePreview, {
      run,
      artifacts: [
        { path: 'changes.diff', purpose: 'diff' },
        { path: 'report.md', purpose: 'report' },
        { path: 'raw.bin', purpose: 'artifact' },
      ],
      gatewayUrl: 'http://127.0.0.1:4100',
      artifactAuthHeaders: {},
      onOpenVisual: (uri) => openedVisuals.push(uri),
      onOpenDocument: (artifact) => openedDocs.push(artifact.path),
      onOpenDiffArtifact: (artifact) => openedDiffs.push(artifact.path),
      onOpenArtifact: (path) => openedArtifacts.push(path),
      onOpenArtifacts: noop,
    }),
  );
  assert.match(nonVisualHtml, />DIFF</);
  assert.match(nonVisualHtml, />DOCUMENT</);
  assert.match(nonVisualHtml, />OTHER</);
  capturedPressables[1]?.onPress?.();
  capturedPressables[2]?.onPress?.();
  capturedPressables[3]?.onPress?.();
  assert.deepEqual(openedDiffs, ['changes.diff']);
  assert.deepEqual(openedDocs, ['report.md']);
  assert.deepEqual(openedArtifacts, ['raw.bin']);
});
