import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });

import type { Run, SlotRunHistoryEntry } from '@farmslot/protocol';

import { fallbackTaskProgressSummary } from '../../../lib/task-progress';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
}

function primitive(tag: string) {
  return ({ children, testID }: PrimitiveProps) =>
    React.createElement(tag, testID ? { 'data-testid': testID } : null, children);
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

mock.module('expo-router', {
  namedExports: {
    useRouter: () => ({
      push: () => undefined,
      replace: () => undefined,
      setParams: () => undefined,
    }),
  },
});

mock.module('../../../components/BeforeAfterPreview', {
  namedExports: {
    BeforeAfterPreview: ({ title }: { title?: string }) =>
      React.createElement('div', { 'data-testid': 'before-after' }, title ?? 'compare'),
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

async function loadPanels() {
  return import('./slot-workspace-panels');
}

function makeRun(): Run {
  return {
    id: 'run-123456',
    familyId: 'fam-abcdef',
    slotId: 'slot-1',
    lane: 'production',
    branch: 'refactor/quality-phase-3g-slot-workspace-panels',
    taskFile: 'TASK.md',
    project: 'farmslot',
    flowType: 'dev',
    ticketOrPr: '#2756 Phase 3G',
    status: 'reviewing',
    summary: 'Decompose slot workspace panels',
    prNumber: 2756,
    createdAt: '2026-12-06T10:00:00Z',
    updatedAt: '2026-12-06T11:00:00Z',
    steps: [
      {
        name: 'review',
        status: 'running',
        detail: 'Checking evidence',
        outputs: {
          artifactManifest: [
            { path: 'changes.diff', purpose: 'diff' },
            { path: 'screen-before.png', purpose: 'screenshot-before' },
            { path: 'screen-after.png', purpose: 'screenshot-after' },
          ],
        },
      },
    ],
    decisions: [
      {
        id: 'dec-1',
        type: 'review_posting',
        title: 'Review workspace ready',
        description: 'Check evidence before merge',
        actions: [],
        context: {
          artifactManifest: [
            { path: 'changes.diff', purpose: 'diff' },
            { path: 'screen-before.png', purpose: 'screenshot-before' },
            { path: 'screen-after.png', purpose: 'screenshot-after' },
          ],
        },
        createdAt: '2026-12-06T10:30:00Z',
      },
      {
        id: 'dec-2',
        type: 'retrospective',
        title: 'Run retrospective',
        description: 'Review lessons learned',
        actions: [],
        createdAt: '2026-12-06T10:45:00Z',
      },
    ],
    metrics: { nudgeCount: 0, model: 'gpt-5.2-codex', runner: 'codex' },
  };
}

function makeHistoryEntry(): SlotRunHistoryEntry {
  return {
    runId: 'run-prev-99',
    familyId: 'fam-prev',
    project: 'farmslot',
    branch: 'fix/prev',
    flowType: 'fix-bug',
    ticketOrPr: '#2700 Previous run',
    status: 'done',
    createdAt: '2026-12-05T09:59:00Z',
    updatedAt: '2026-12-05T10:00:00Z',
    durationMs: 42_000,
    runner: 'codex',
    model: 'gpt-5.2-codex',
    taskFile: 'TASK.md',
    taskDir: '/tmp/task',
    artifactDir: '/tmp/artifacts',
    prNumber: 2700,
    visualPairCount: 1,
    diffStat: { available: true, files: 2, additions: 12, deletions: 4 },
    runRecordPath: '/tmp/run.json',
    currentForSlot: false,
  };
}

test('slot-workspace-panels barrel preserves all 31 original exports', async () => {
  const panels = await loadPanels();
  const expectedExports = [
    'SlotWorkspaceSection',
    'FocusedSlotArtifactCard',
    'focusedArtifactKindLabel',
    'shouldOpenFocusedArtifactAsDiff',
    'ActiveRunWorkspaceCard',
    'SlotMissingGateFocusPanel',
    'SlotDiffFocusPanel',
    'SlotCompareFocusPanel',
    'SlotTerminalFocusPanel',
    'SlotRetroFocusPanel',
    'SlotBeforeAfterPriorityPanel',
    'SlotCockpitSummary',
    'familyRetrosCockpitValue',
    'gateStateLabel',
    'workspaceGateCockpitHint',
    'workspaceRetroCockpitHint',
    'CockpitTile',
    'SlotFamilyContextPanel',
    'FamilyRetroSignalAction',
    'FamilyContextMetric',
    'decisionPresentationForRun',
    'SlotDecisionSignalsPanel',
    'RunEvidencePreviewPanel',
    'SlotRecipeEvidencePanel',
    'WorkspaceGateCard',
    'workspaceGateMetricAction',
    'recipeStatusColor',
    'HistoryRunCard',
    'WorkspaceMetric',
    'WorkspaceAction',
    'healthColor',
  ] as const;

  for (const name of expectedExports) {
    assert.equal(typeof panels[name], 'function', `expected ${name} export to be a function`);
  }
});

test('SlotWorkspaceSection renders ready workspace and active run across route workspaces', async () => {
  const panels = await loadPanels();
  const baseProps = {
    slotId: 'slot-1',
    slotCurrentRunId: 'run-123456',
    recipeRuns: [],
    recipeRunsLoaded: true,
    selectedRecipeRunId: null,
    familySnapshot: null,
    history: [makeHistoryEntry()],
    historyRecipeEvidence: {},
    historyRunVisualEvidence: {},
    gatewayUrl: 'http://127.0.0.1:4100',
    artifactAuthHeaders: {},
    workspaceRouteContext: { workspace: 'slot' as const },
    onOpenTerminal: () => undefined,
    onSelectRecipeRun: () => undefined,
  };

  const readyHtml = renderToStaticMarkup(
    React.createElement(panels.SlotWorkspaceSection, { ...baseProps, run: null }),
  );
  assert.match(readyHtml, /Ready workspace/);
  assert.match(readyHtml, /Recent on this slot/);
  assert.match(readyHtml, /#2700 Previous run/);

  const run = makeRun();
  const fallbackTaskProgress = fallbackTaskProgressSummary(run);
  const routeExpectations: Array<
    readonly [
      (
        | 'ready'
        | 'review'
        | 'retro'
        | 'compare'
        | 'recipe'
        | 'artifacts'
        | 'diff'
        | 'terminal'
        | 'family'
      ),
      RegExp,
    ]
  > = [
    ['ready', /No ready gate yet/],
    ['review', /Review workspace focus/],
    ['retro', /Retro workspace/],
    ['compare', /Compare focus/],
    ['recipe', /Recipe files/],
    ['artifacts', /Evidence workspace focus/],
    ['diff', /Diff workspace/],
    ['terminal', /Terminal context/],
    ['family', /Workspace cockpit/],
  ];

  for (const [routeWorkspace, expectedPattern] of routeExpectations) {
    const html = renderToStaticMarkup(
      React.createElement(panels.SlotWorkspaceSection, {
        ...baseProps,
        run,
        focusedArtifactPath: 'changes.diff',
        fallbackTaskProgress,
        routeWorkspace,
      }),
    );
    assert.match(html, /Focused artifact/, routeWorkspace);
    assert.match(html, /Workspace cockpit/, routeWorkspace);
    assert.match(html, /task-progress/, routeWorkspace);
    assert.match(html, expectedPattern, routeWorkspace);
  }
});

test('pure helpers retain expected classification and tone behavior', async () => {
  const panels = await loadPanels();
  assert.equal(panels.focusedArtifactKindLabel('changes.diff'), 'diff');
  assert.equal(panels.shouldOpenFocusedArtifactAsDiff('changes.diff'), true);
  assert.equal(panels.shouldOpenFocusedArtifactAsDiff('report.txt'), false);
  assert.equal(panels.familyRetrosCockpitValue(null), '-');
  assert.equal(panels.healthColor('OK'), panels.healthColor('LOCAL'));
  // A cold device or dev server reads muted like an unprobed value; only FAIL reads red.
  for (const off of ['OFF', 'sim:OFF', 'emu:OFF']) {
    assert.equal(panels.healthColor(off), panels.healthColor('-'), off);
  }
  for (const fail of ['FAIL', 'sim:FAIL', 'emu:FAIL']) {
    assert.notEqual(panels.healthColor(fail), panels.healthColor('-'), fail);
    assert.notEqual(panels.healthColor(fail), panels.healthColor('OK'), fail);
  }
  assert.notEqual(panels.recipeStatusColor('pass'), panels.recipeStatusColor('fail'));
  const onArtifacts = () => undefined;
  const onDiff = () => undefined;
  assert.equal(
    panels.workspaceGateMetricAction('Evidence', onArtifacts, undefined, onDiff),
    onArtifacts,
  );
  assert.equal(panels.workspaceGateMetricAction('Diff', onArtifacts, undefined, onDiff), onDiff);
});
