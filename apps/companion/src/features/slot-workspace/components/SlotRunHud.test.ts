import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type {
  SlotInspectorTab,
  UnifiedSlotBlockedAlert,
  UnifiedSlotHudModel,
} from '../unified-slot-hud-model';

interface PrimitiveProps {
  children?: ReactNode;
  testID?: string;
  disabled?: boolean;
  onPress?: () => void;
}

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
    Pressable: primitive('button'),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: primitive('span'),
    View: primitive('div'),
  },
});

function makeActiveModel(overrides: Partial<UnifiedSlotHudModel> = {}): UnifiedSlotHudModel {
  return {
    mode: 'active',
    statusKind: 'active',
    pinnedHistoricalRun: false,
    canStartRun: false,
    slotId: 'macwork-ff-1',
    branch: 'feat/unified-slot',
    runId: 'run-42',
    runTitle: 'PR #2698',
    phaseLabel: 'Monitoring',
    phaseToneColor: '#818cf8',
    stepProgress: { completed: 3, total: 5, label: '3/5' },
    checklistLabel: '4/6 checks · 67%',
    formattedSpend: '$0.42',
    blockedAlert: null,
    evidenceCount: 3,
    visualPairCount: 1,
    hasEvidence: true,
    availableModes: { native: true, terminal: true },
    defaultConversationMode: 'native',
    defaultViewMode: 'timeline',
    nativeTarget: null,
    availableSheetTabs: ['evidence', 'diff', 'files', 'timeline', 'slot-controls'],
    defaultSheetTab: 'evidence',
    ...overrides,
  };
}

test('SlotRunHud renders 1-line active status strip with progress, spend, evidence chip, and no blocked banner when healthy', async () => {
  pressHandlers.clear();
  const openedTabs: Array<SlotInspectorTab | undefined> = [];
  const { SlotRunHud } = await import('./SlotRunHud');

  const markup = renderToStaticMarkup(
    React.createElement(SlotRunHud, {
      model: makeActiveModel(),
      onOpenInspector: (tab) => openedTabs.push(tab),
    }),
  );

  assert.match(markup, /data-testid="companion-slot-hud-active"/);
  assert.match(markup, /Monitoring/);
  assert.match(markup, /3\/5/);
  assert.match(markup, /\$0\.42/);
  assert.match(markup, /Evidence · 3/);
  assert.doesNotMatch(markup, /companion-slot-hud-blocked/);

  pressHandlers.get('companion-slot-hud-evidence')?.();
  pressHandlers.get('companion-slot-hud-expand')?.();
  assert.deepEqual(openedTabs, ['evidence', 'evidence']);
});

test('SlotRunHud renders conditional single-row blocked banner and routes tap to onPressBlockedAlert', async () => {
  pressHandlers.clear();
  const alerts: UnifiedSlotBlockedAlert[] = [];
  const { SlotRunHud } = await import('./SlotRunHud');

  const alert: UnifiedSlotBlockedAlert = {
    tone: 'warn',
    reason: 'Ready to publish PR #2698',
    decisionId: 'dec-1',
    decisionKind: 'ready',
    actionLabel: 'Review →',
  };

  const markup = renderToStaticMarkup(
    React.createElement(SlotRunHud, {
      model: makeActiveModel({
        phaseLabel: 'Awaiting review',
        formattedSpend: null,
        blockedAlert: alert,
        defaultSheetTab: 'gate',
      }),
      onOpenInspector: () => undefined,
      onPressBlockedAlert: (pressed) => alerts.push(pressed),
    }),
  );

  assert.match(markup, /data-testid="companion-slot-hud-blocked"/);
  assert.match(markup, /Ready to publish PR #2698/);
  assert.match(markup, /Review →/);
  assert.doesNotMatch(markup, /companion-slot-hud-spend/);

  pressHandlers.get('companion-slot-hud-blocked')?.();
  assert.deepEqual(alerts, [alert]);
});

test('SlotRunHud renders muted 1-line idle bar with branch and Start Run CTA only when canStartRun is true', async () => {
  pressHandlers.clear();
  let startCalls = 0;
  const openedTabs: Array<SlotInspectorTab | undefined> = [];
  const { SlotRunHud } = await import('./SlotRunHud');

  const markup = renderToStaticMarkup(
    React.createElement(SlotRunHud, {
      model: makeActiveModel({
        mode: 'idle',
        statusKind: 'idle',
        canStartRun: true,
        branch: 'main',
        runId: null,
        runTitle: null,
        phaseLabel: 'Idle',
        stepProgress: null,
        formattedSpend: null,
        blockedAlert: null,
        evidenceCount: 0,
        hasEvidence: false,
        defaultSheetTab: 'slot-controls',
      }),
      onOpenInspector: (tab) => openedTabs.push(tab),
      onStartRun: () => {
        startCalls += 1;
      },
    }),
  );

  assert.match(markup, /data-testid="companion-slot-hud-idle"/);
  assert.match(markup, /Idle/);
  assert.match(markup, /main/);
  assert.match(markup, /Start Run/);
  assert.doesNotMatch(markup, /companion-slot-hud-active|companion-slot-hud-blocked/);

  pressHandlers.get('companion-slot-hud-start-run')?.();
  pressHandlers.get('companion-slot-hud-expand')?.();
  assert.equal(startCalls, 1);
  assert.deepEqual(openedTabs, ['slot-controls']);

  // Non-dispatchable / manual slot suppresses Start Run button.
  const manualMarkup = renderToStaticMarkup(
    React.createElement(SlotRunHud, {
      model: makeActiveModel({
        mode: 'idle',
        statusKind: 'unavailable',
        canStartRun: false,
        phaseLabel: 'Manual',
        branch: 'main',
        runId: null,
        runTitle: null,
        stepProgress: null,
        formattedSpend: null,
        blockedAlert: null,
        evidenceCount: 0,
        hasEvidence: false,
        defaultSheetTab: 'slot-controls',
      }),
      onOpenInspector: () => undefined,
      onStartRun: () => undefined,
    }),
  );
  assert.match(manualMarkup, /Manual/);
  assert.doesNotMatch(manualMarkup, /companion-slot-hud-start-run/);
});

test('SlotRunHud shows 1-tap Screen capture pill on live slots and hides it on pinned historical runs', async () => {
  pressHandlers.clear();
  let captureTaps = 0;
  const { SlotRunHud } = await import('./SlotRunHud');

  const activeMarkup = renderToStaticMarkup(
    React.createElement(SlotRunHud, {
      model: makeActiveModel(),
      onOpenInspector: () => undefined,
      onCaptureScreen: () => {
        captureTaps += 1;
      },
    }),
  );
  assert.match(activeMarkup, /data-testid="companion-slot-hud-capture"/);
  assert.match(activeMarkup, /Screen/);
  pressHandlers.get('companion-slot-hud-capture')?.();
  assert.equal(captureTaps, 1);

  const busyMarkup = renderToStaticMarkup(
    React.createElement(SlotRunHud, {
      model: makeActiveModel(),
      onOpenInspector: () => undefined,
      onCaptureScreen: () => undefined,
      capturingScreen: true,
    }),
  );
  assert.match(busyMarkup, /Capturing…/);

  const historicalMarkup = renderToStaticMarkup(
    React.createElement(SlotRunHud, {
      model: makeActiveModel({ mode: 'idle', statusKind: 'historical', pinnedHistoricalRun: true }),
      onOpenInspector: () => undefined,
      onCaptureScreen: () => undefined,
    }),
  );
  assert.doesNotMatch(historicalMarkup, /companion-slot-hud-capture/);
});

test('SlotRunHud renders 1-tap Watch toggle button in active run HUD', async () => {
  pressHandlers.clear();
  let toggles = 0;
  const { SlotRunHud } = await import('./SlotRunHud');

  const unwatched = renderToStaticMarkup(
    React.createElement(SlotRunHud, {
      model: makeActiveModel(),
      onOpenInspector: () => undefined,
      watched: false,
      onToggleWatch: () => {
        toggles += 1;
      },
    }),
  );
  assert.match(unwatched, /data-testid="companion-slot-hud-watch"/);
  assert.match(unwatched, /data-icon="star-outline"/);
  pressHandlers.get('companion-slot-hud-watch')?.();
  assert.equal(toggles, 1);

  const watchedMarkup = renderToStaticMarkup(
    React.createElement(SlotRunHud, {
      model: makeActiveModel(),
      onOpenInspector: () => undefined,
      watched: true,
      onToggleWatch: () => undefined,
    }),
  );
  assert.match(watchedMarkup, /data-icon="star"/);
});
