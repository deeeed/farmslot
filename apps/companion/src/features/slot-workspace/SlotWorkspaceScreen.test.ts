import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { SlotWorkspaceViewMode, UnifiedSlotHudModel } from './unified-slot-hud-model';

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

mock.module('react-native', {
  namedExports: {
    Pressable: primitive('button'),
    StyleSheet: { create: (styles: unknown) => styles },
    Text: primitive('span'),
    View: primitive('div'),
  },
});

mock.module('../../components/ResourceReadStatus', {
  namedExports: { ResourceReadStatus: () => null },
});

const captured: {
  nativeProps: Record<string, unknown> | null;
  terminalProps: Record<string, unknown> | null;
  timelineProps: Record<string, unknown> | null;
  hudProps: Record<string, unknown> | null;
  sheetProps: Record<string, unknown> | null;
} = {
  nativeProps: null,
  terminalProps: null,
  timelineProps: null,
  hudProps: null,
  sheetProps: null,
};

function resetCaptured(): void {
  captured.nativeProps = null;
  captured.terminalProps = null;
  captured.timelineProps = null;
  captured.hudProps = null;
  captured.sheetProps = null;
}

mock.module('../../store/watchlist', {
  namedExports: {
    useWatchlistStore: (
      selector: (s: { items: unknown[]; toggleRunWatch: () => void }) => unknown,
    ) => selector({ items: [], toggleRunWatch: () => undefined }),
  },
});

mock.module('./components/SlotTimelineOverview', {
  namedExports: {
    SlotTimelineOverview: (props: Record<string, unknown>) => {
      captured.timelineProps = props;
      return React.createElement('div', { 'data-testid': 'mock-slot-timeline-overview' });
    },
  },
});

mock.module('../native-conversation/NativeConversation', {
  namedExports: {
    NativeConversation: (props: Record<string, unknown>) => {
      captured.nativeProps = props;
      return React.createElement('div', { 'data-testid': 'mock-native-conversation' });
    },
  },
});

mock.module('../terminal/ResolvedTerminal', {
  namedExports: {
    ResolvedTerminal: (props: Record<string, unknown>) => {
      captured.terminalProps = props;
      return React.createElement('div', { 'data-testid': 'mock-resolved-terminal' });
    },
  },
});

mock.module('../planning/PendingDispatchBanner', {
  namedExports: { PendingDispatchBanner: () => null },
});

mock.module('./components/SlotRunHud', {
  namedExports: {
    SlotRunHud: (props: Record<string, unknown>) => {
      captured.hudProps = props;
      return React.createElement('div', { 'data-testid': 'mock-slot-run-hud' });
    },
  },
});

mock.module('./components/SlotInspectorSheet', {
  namedExports: {
    SlotInspectorSheet: (props: Record<string, unknown>) => {
      captured.sheetProps = props;
      return props.visible
        ? React.createElement('div', { 'data-testid': 'mock-slot-inspector-sheet' })
        : null;
    },
  },
});

let controllerState: Record<string, unknown> = {};

mock.module('./use-slot-workspace-controller', {
  namedExports: {
    useSlotWorkspaceController: () => controllerState,
  },
});

function makeHudModel(overrides: Partial<UnifiedSlotHudModel> = {}): UnifiedSlotHudModel {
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
    checklistLabel: null,
    formattedSpend: '$0.42',
    blockedAlert: null,
    evidenceCount: 2,
    visualPairCount: 1,
    hasEvidence: true,
    availableModes: { native: true, terminal: true },
    defaultConversationMode: 'native',
    defaultViewMode: 'timeline',
    nativeTarget: {
      sessionId: 'sess-worker-99',
      executionNodeId: 'macwork',
      runId: 'run-42',
      contextId: 'ctx-primary',
      leaseId: 'lease-1',
      generation: 'gen-2',
      label: 'Primary Worker',
      readOnly: false,
      source: 'run-context',
    },
    availableSheetTabs: ['evidence', 'diff', 'files', 'timeline', 'slot-controls'],
    defaultSheetTab: 'evidence',
    ...overrides,
  };
}

function makeController(overrides: Record<string, unknown> = {}) {
  return {
    insets: { top: 0, right: 0, bottom: 20, left: 0 },
    router: { setParams: () => undefined },
    id: 'macwork-ff-1',
    slot: { slot: 'macwork-ff-1', machine: 'macwork', platform: 'ios', health: {}, branch: 'main' },
    workspaceRunId: 'run-42',
    boundRunId: 'run-42',
    requestedArtifactPath: '',
    workspaceRouteContext: { workspace: 'slot' },
    taskProgressError: null,
    currentRun: { id: 'run-42', status: 'monitoring' },
    runObservation: { status: 'ready' },
    retryRead: async () => undefined,
    readObservations: [],
    currentRecipeRuns: [],
    currentRecipeRunsLoaded: true,
    currentEvidenceModel: null,
    familySnapshot: null,
    selectedRecipeRunId: null,
    slotHistory: [],
    historyRecipeEvidence: {},
    historyRunVisualEvidence: {},
    shouldShowTaskProgress: false,
    activeTaskProgress: undefined,
    fallbackTaskProgress: null,
    gatewayUrl: 'ws://gateway.test:8809/ws',
    artifactAuthHeaders: {},
    setSelectedRecipeRunId: () => undefined,
    openLiveTerminal: () => undefined,
    openFullTimeline: () => undefined,
    unifiedHudModel: makeHudModel(),
    conversationMode: 'native' as SlotWorkspaceViewMode,
    setConversationMode: () => undefined,
    inspectorOpen: false,
    inspectorTab: 'evidence',
    openInspector: () => undefined,
    closeInspector: () => undefined,
    setInspectorTab: () => undefined,
    openBlockedAlert: () => undefined,
    startRunOnSlot: () => undefined,
    switchToLiveSlot: () => undefined,
    ...overrides,
  };
}

test('SlotWorkspaceScreen renders SlotRunHud, Chat/Terminal switch, and embedded NativeConversation by default when native session is bound', async () => {
  pressHandlers.clear();
  resetCaptured();

  const selectedModes: SlotWorkspaceViewMode[] = [];
  controllerState = makeController({
    setConversationMode: (mode: SlotWorkspaceViewMode) => selectedModes.push(mode),
  });

  const { default: SlotWorkspaceScreen } = await import('./SlotWorkspaceScreen');
  const markup = renderToStaticMarkup(React.createElement(SlotWorkspaceScreen));

  assert.match(markup, /data-testid="companion-screen-slot-workspace"/);
  assert.match(markup, /data-testid="companion-slot-mode-switch"/);
  assert.match(markup, /data-testid="companion-slot-mode-timeline"/);
  assert.match(markup, /data-testid="companion-slot-mode-native"/);
  assert.match(markup, /data-testid="companion-slot-mode-terminal"/);
  assert.match(markup, /data-testid="mock-slot-run-hud"/);
  assert.match(markup, /data-testid="mock-native-conversation"/);
  assert.doesNotMatch(markup, /data-testid="mock-resolved-terminal"/);
  assert.doesNotMatch(markup, /data-testid="mock-slot-inspector-sheet"/);

  assert.equal(captured.nativeProps?.embedded, true);
  assert.equal(captured.nativeProps?.bottomSafeArea, true);
  assert.equal(captured.nativeProps?.hideRunProgressStrip, true);
  assert.equal(captured.nativeProps?.hideWatchToggle, true);
  assert.equal(captured.nativeProps?.suppressSharedViewSelection, true);
  assert.equal(captured.nativeProps?.forceReadOnly, false);
  assert.deepEqual(captured.nativeProps?.params, {
    sessionId: 'sess-worker-99',
    executionNodeId: 'macwork',
    runId: 'run-42',
    contextId: 'ctx-primary',
    leaseId: 'lease-1',
    generation: 'gen-2',
  });

  pressHandlers.get('companion-slot-mode-timeline')?.();
  pressHandlers.get('companion-slot-mode-terminal')?.();
  assert.deepEqual(selectedModes, ['timeline', 'terminal']);
});

test('SlotWorkspaceScreen renders SlotTimelineOverview when conversationMode is timeline on an active run', async () => {
  pressHandlers.clear();
  resetCaptured();

  controllerState = makeController({
    conversationMode: 'timeline',
  });

  const { default: SlotWorkspaceScreen } = await import('./SlotWorkspaceScreen');
  const markup = renderToStaticMarkup(React.createElement(SlotWorkspaceScreen));

  assert.match(markup, /data-testid="mock-slot-timeline-overview"/);
  assert.doesNotMatch(markup, /data-testid="mock-native-conversation"/);
  assert.doesNotMatch(markup, /data-testid="mock-resolved-terminal"/);
  assert.equal(captured.hudProps?.watched, false);
});

test('SlotWorkspaceScreen switches to ResolvedTerminal with slot shell override when toggled from native worker and keeps conversation mounted behind open SlotInspectorSheet', async () => {
  pressHandlers.clear();
  resetCaptured();

  controllerState = makeController({
    conversationMode: 'terminal',
    inspectorOpen: true,
    inspectorTab: 'evidence',
  });

  const { default: SlotWorkspaceScreen } = await import('./SlotWorkspaceScreen');
  const markup = renderToStaticMarkup(React.createElement(SlotWorkspaceScreen));

  assert.match(markup, /data-testid="mock-resolved-terminal"/);
  assert.match(markup, /data-testid="mock-slot-inspector-sheet"/);
  assert.doesNotMatch(markup, /data-testid="mock-native-conversation"/);
  assert.equal(captured.terminalProps?.embedded, true);
  assert.equal(captured.terminalProps?.suppressSharedViewSelection, true);
  assert.deepEqual(captured.terminalProps?.selector, {
    slotId: 'macwork-ff-1',
    runId: 'run-42',
    shell: true,
  });
});

test('SlotWorkspaceScreen omits Chat/Terminal switch and disables autoReinit on an idle slot', async () => {
  pressHandlers.clear();
  resetCaptured();
  controllerState = makeController({
    currentRun: null,
    workspaceRunId: null,
    boundRunId: null,
    conversationMode: 'terminal',
    unifiedHudModel: makeHudModel({
      mode: 'idle',
      statusKind: 'idle',
      canStartRun: true,
      runId: null,
      runTitle: null,
      availableModes: { native: false, terminal: true },
      defaultConversationMode: 'terminal',
      nativeTarget: null,
    }),
  });

  const { default: SlotWorkspaceScreen } = await import('./SlotWorkspaceScreen');
  const markup = renderToStaticMarkup(React.createElement(SlotWorkspaceScreen));

  assert.doesNotMatch(markup, /data-testid="companion-slot-mode-switch"/);
  assert.match(markup, /data-testid="mock-resolved-terminal"/);
  assert.equal(captured.terminalProps?.autoReinit, false);
  assert.deepEqual(captured.terminalProps?.selector, {
    slotId: 'macwork-ff-1',
  });
});

test('SlotWorkspaceScreen keeps pinned historical runs read-only without mounting live slot terminal', async () => {
  pressHandlers.clear();
  resetCaptured();
  let switched = 0;
  controllerState = makeController({
    currentRun: { id: 'run-old', status: 'done' },
    workspaceRunId: 'run-old',
    boundRunId: 'run-live',
    conversationMode: 'terminal',
    switchToLiveSlot: () => {
      switched += 1;
    },
    unifiedHudModel: makeHudModel({
      mode: 'idle',
      statusKind: 'historical',
      pinnedHistoricalRun: true,
      canStartRun: false,
      runId: 'run-old',
      runTitle: 'Old PR #100',
      availableModes: { native: false, terminal: false },
      defaultConversationMode: 'terminal',
      nativeTarget: null,
    }),
  });

  const { default: SlotWorkspaceScreen } = await import('./SlotWorkspaceScreen');
  const markup = renderToStaticMarkup(React.createElement(SlotWorkspaceScreen));

  assert.match(markup, /data-testid="companion-slot-historical-readonly"/);
  assert.doesNotMatch(markup, /data-testid="mock-resolved-terminal"/);
  assert.doesNotMatch(markup, /data-testid="mock-native-conversation"/);

  pressHandlers.get('companion-slot-historical-live-slot')?.();
  assert.equal(switched, 1);
});

test('SlotWorkspaceScreen wires liveSlotCapture to NativeConversation in chat mode and inline error + inspector in terminal mode', async () => {
  pressHandlers.clear();
  resetCaptured();
  let dismissed = 0;
  let openedEvidence = 0;
  const liveSlotCapture = {
    capturing: false,
    capture: null,
    unavailableReason: 'Browser · CDP :9222 is not reachable.',
    captureNow: async () => undefined,
    dismissError: () => {
      dismissed += 1;
    },
    consumeCapture: () => undefined,
    cancelCapture: () => undefined,
  };

  controllerState = makeController({
    conversationMode: 'native',
    liveSlotCapture,
  });
  const { default: SlotWorkspaceScreen } = await import('./SlotWorkspaceScreen');
  const nativeMarkup = renderToStaticMarkup(React.createElement(SlotWorkspaceScreen));

  assert.equal(captured.nativeProps?.liveSlotCapture, liveSlotCapture);
  assert.equal(captured.sheetProps?.terminalLiveSlotCapture, undefined);
  assert.doesNotMatch(nativeMarkup, /data-testid="companion-slot-capture-error"/);

  // In terminal mode, SlotWorkspaceScreen owns the inline error banner and hands capture to SlotInspectorSheet.
  pressHandlers.clear();
  resetCaptured();
  controllerState = makeController({
    conversationMode: 'terminal',
    liveSlotCapture,
    openInspector: (tab?: string) => {
      if (tab === 'evidence') openedEvidence += 1;
    },
  });
  const terminalMarkup = renderToStaticMarkup(React.createElement(SlotWorkspaceScreen));
  assert.match(terminalMarkup, /data-testid="companion-slot-capture-error"/);
  assert.match(terminalMarkup, /Browser · CDP :9222 is not reachable/);
  assert.equal(captured.sheetProps?.terminalLiveSlotCapture, liveSlotCapture);

  pressHandlers.get('companion-slot-capture-error-evidence')?.();
  assert.equal(dismissed, 1);
  assert.equal(openedEvidence, 1);
});
