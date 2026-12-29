import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { Run, TaskProgressStructured } from '@farmslot/protocol';

import type {
  SlotInspectorTab,
  SlotWorkspaceViewMode,
  UnifiedSlotHudModel,
} from '../unified-slot-hud-model';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  disabled?: boolean;
  onPress?: () => void;
}

const openedUrls: string[] = [];
const pressHandlers = new Map<string, () => void>();

function primitive(tag: string) {
  return ({ children, testID, disabled, onPress }: PrimitiveProps) => {
    if (testID && onPress && !disabled) pressHandlers.set(testID, onPress);
    return React.createElement(tag, { 'data-testid': testID, disabled }, children);
  };
}

mock.module('@expo/vector-icons', {
  namedExports: {
    Ionicons: ({ name }: { name?: string }) => React.createElement('i', { 'data-icon': name }),
  },
});

mock.module('react-native', {
  namedExports: {
    Linking: {
      openURL: async (url: string) => {
        openedUrls.push(url);
      },
    },
    Pressable: primitive('button'),
    ScrollView: primitive('div'),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: primitive('span'),
    View: primitive('div'),
  },
});

mock.module('react-native-safe-area-context', {
  namedExports: {
    useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 24, left: 0 }),
  },
});

mock.module('../../../lib/feedback', { namedExports: { toast: { error: () => undefined } } });

mock.module('../../../lib/haptics', {
  namedExports: {
    triggerSelectionHaptic: () => undefined,
  },
});

mock.module('../../../components/RunPipeline', {
  namedExports: {
    RunElapsedTime: () => React.createElement('span', { 'data-testid': 'mock-elapsed' }, '5m'),
    RunPipelineFull: () => React.createElement('div', { 'data-testid': 'mock-pipeline-full' }),
  },
});

mock.module('../../../components/TaskProgressPanel', {
  namedExports: {
    TaskProgressPanel: () => React.createElement('div', { 'data-testid': 'mock-task-progress' }),
  },
});

mock.module('../../run-detail/components/RunCostCard', {
  namedExports: {
    RunCostCard: () => React.createElement('div', { 'data-testid': 'mock-cost-card' }),
  },
});

function makeHudModel(overrides: Partial<UnifiedSlotHudModel> = {}): UnifiedSlotHudModel {
  return {
    mode: 'active',
    statusKind: 'active',
    pinnedHistoricalRun: false,
    canStartRun: false,
    slotId: 'macwork-ff-1',
    branch: 'feat/orchestrator',
    runId: 'run-42',
    runTitle: 'PR #128',
    phaseLabel: 'Monitoring',
    phaseToneColor: '#818cf8',
    stepProgress: { completed: 2, total: 4, label: '2/4' },
    checklistLabel: null,
    formattedSpend: '$0.42',
    blockedAlert: null,
    evidenceCount: 3,
    visualPairCount: 2,
    hasEvidence: true,
    availableModes: { native: true, terminal: true },
    defaultConversationMode: 'native',
    defaultViewMode: 'timeline',
    nativeTarget: null,
    availableSheetTabs: ['evidence', 'gate', 'diff', 'files', 'timeline', 'slot-controls'],
    defaultSheetTab: 'evidence',
    ...overrides,
  };
}

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-42',
    familyId: 'fam-1',
    project: 'companion-demo',
    flowType: 'feature',
    ticketOrPr: 'PR #128',
    status: 'monitoring',
    slotId: 'macwork-ff-1',
    branch: 'feat/orchestrator',
    createdAt: '2026-12-03T08:00:00.000Z',
    updatedAt: '2026-12-03T08:15:00.000Z',
    steps: [
      { name: 'prepare', status: 'done' },
      { name: 'dispatch', status: 'done' },
      { name: 'monitor', status: 'running', detail: 'Checking build' },
      { name: 'human-gate', status: 'pending' },
    ],
    decisions: [],
    metrics: { nudgeCount: 0, model: 'gpt-5.2-codex', runner: 'codex' },
    ...overrides,
  } as Run;
}

test('SlotTimelineOverview renders current step, stage actions, evidence preview, pipeline, checklist, cost card, and routes 1-tap actions', async () => {
  pressHandlers.clear();
  const openedTabs: Array<SlotInspectorTab | undefined> = [];
  const selectedModes: SlotWorkspaceViewMode[] = [];

  const { SlotTimelineOverview } = await import('./SlotTimelineOverview');
  const markup = renderToStaticMarkup(
    React.createElement(SlotTimelineOverview, {
      model: makeHudModel(),
      run: makeRun(),
      shouldShowTaskProgress: true,
      activeTaskProgress: {
        schema: {
          flowType: 'feature',
          title: 'Checklist',
          totalSteps: 3,
          phases: [],
        },
        phases: [],
        completedSteps: 1,
        totalSteps: 3,
        currentPhase: 'implement',
        currentStep: 'Wire overview',
      } satisfies TaskProgressStructured,
      onSelectViewMode: (mode) => selectedModes.push(mode),
      onOpenInspector: (tab) => openedTabs.push(tab),
    }),
  );

  assert.match(markup, /data-testid="companion-slot-timeline-overview"/);
  assert.match(markup, /data-testid="companion-slot-timeline-current-step"/);
  assert.match(markup, /data-testid="companion-slot-timeline-actions"/);
  assert.match(markup, /Review Evidence \(3\)/);
  assert.match(markup, /Review Diff/);
  assert.match(markup, /Talk to Agent/);
  assert.match(markup, /2 visual items ready · Tap to review →/);
  assert.match(markup, /data-testid="mock-pipeline-full"/);
  assert.match(markup, /data-testid="mock-task-progress"/);
  assert.match(markup, /data-testid="mock-cost-card"/);
  assert.doesNotMatch(markup, /companion-slot-timeline-watch/);

  pressHandlers.get('companion-slot-timeline-action-review-evidence')?.();
  pressHandlers.get('companion-slot-timeline-action-review-diff')?.();
  pressHandlers.get('companion-slot-timeline-action-talk-agent')?.();
  pressHandlers.get('companion-slot-timeline-evidence-preview')?.();

  assert.deepEqual(openedTabs, ['evidence', 'diff', 'evidence']);
  assert.deepEqual(selectedModes, ['native']);
});

test('a published PR opens from the overview and the visuals no longer ask for a review', async () => {
  const { SlotTimelineOverview } = await import('./SlotTimelineOverview');
  const markup = renderToStaticMarkup(
    React.createElement(SlotTimelineOverview, {
      model: makeHudModel(),
      run: makeRun({
        prPublications: [
          {
            pr: { host: 'github.com', repo: 'org/repo', number: 128 },
            publishedAt: '2026-12-03T08:20:00.000Z',
          },
        ],
      }),
      shouldShowTaskProgress: false,
      onSelectViewMode: () => undefined,
      onOpenInspector: () => undefined,
    }),
  );
  assert.match(markup, /Open PR #128/);
  assert.doesNotMatch(markup, /Tap to review/);
  pressHandlers.get('companion-slot-timeline-action-open-pr')?.();
  assert.deepEqual(openedUrls, ['https://github.com/org/repo/pull/128']);
});
