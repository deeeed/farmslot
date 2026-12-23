import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LayoutChangeEvent, ScrollViewInstance } from 'react-native';
import {
  Extrapolation,
  interpolate,
  runOnJS,
  useAnimatedReaction,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  type CopilotStatusResult,
  extractRunArtifactManifest,
  type FamilyObservabilityGetResult,
  isTerminalRunStatus,
  Methods,
  type NativeSessionInfo,
  type NativeSessionListResult,
  type RecipeRunArtifactGroup,
  type RunGetResult,
  type RunRecipeRunsForRunResult,
  type SlotRunHistoryEntry,
  type SlotRunHistoryResult,
  type TaskProgressResult,
  viewChoiceField,
} from '@farmslot/protocol';
import {
  nativeObservationQuery,
  type ResourceQuery,
  resourceQuery,
} from '@farmslot/protocol/client-cache';

import { useViewChoice } from '../../components/view-state';
import { observeNativeSlotFrame } from '../../farmslot/run-collections-proof';
import { useResourceQuery } from '../../hooks/useResourceQuery';
import { useRunAcceptance } from '../../hooks/useRunAcceptance';
import {
  artifactsForRecipeRun,
  DECISION_EVIDENCE_RECIPE_RUN_PARAM,
  resolveRecipeRunSelection,
} from '../../lib/artifact-url';
import { companionCopilotWorkspaceKey, copilotHandoffRoute } from '../../lib/copilot-handoff';
import { prRepoFromWorkspaceSource } from '../../lib/pr-links';
import {
  getResourceCache,
  getResourceNativeOwnerId,
  getResourceWorkspaceKey,
} from '../../lib/resource-cache';
import { readErrorMessage } from '../../lib/resource-read-status';
import { useSafeIsFocused } from '../../lib/safe-navigation-focus';
import { summarizeSlotFamilyContext } from '../../lib/slot-family-context';
import {
  hasRunWorkspaceDiff,
  selectSlotCompareTarget,
  selectSlotWorkspaceRunId,
  summarizeSlotWorkspaceGates,
  summarizeSlotWorkspaceRetro,
} from '../../lib/slot-workspace';
import {
  effectiveTaskProgressForRun,
  fallbackTaskProgressSummary,
  isSlotWorkerProgressActive,
  isWorkerProgressActive,
  taskProgressRequestForRun,
} from '../../lib/task-progress';
import {
  selectPrimaryWorkspaceDecision,
  selectReadyWorkspaceDecision,
  selectRetrospectiveWorkspaceDecision,
  selectReviewGateWorkspaceDecision,
  workspaceDecisionKind,
} from '../../lib/workspace-decisions';
import { workspaceGateNavMeta, workspaceRetroNavMeta } from '../../lib/workspace-nav-meta';
import {
  targetWorkspaceRouteContextParams,
  workspaceNavCurrentForRoute,
  workspaceRouteContextParams,
} from '../../lib/workspace-navigation';
import {
  type WorkspaceStickyNavLayout,
  workspaceStickyNavThreshold,
} from '../../lib/workspace-sticky-nav';
import { useConnectionStore } from '../../store/connection';
import { useFleetStore } from '../../store/fleet';
import { heldConnectionCurrent } from '../../store/held-connection';
import { routeParamString } from '../workspace-shared/route-params';

import { decisionEvidenceRouteParams } from './run-card-href';
import {
  buildUnifiedSlotHudModel,
  hasDirectWorkerNativeTarget,
  resolveSlotExecutionNodeId,
  resolveSlotWorkspaceViewMode,
  type SlotInspectorTab,
  type SlotWorkspaceViewMode,
  type SlotWorkspaceViewModePreference,
  type UnifiedSlotBlockedAlert,
} from './unified-slot-hud-model';
import { useFocusedRetainedQuery, useSlotHistoryEvidenceQueries } from './use-slot-history-queries';
import { useSlotLiveScreenshot } from './use-slot-live-screenshot';

const emptyHistory: SlotRunHistoryEntry[] = [];
const emptyRecipes: RecipeRunArtifactGroup[] = [];
const emptyNativeSessions: NativeSessionInfo[] = [];
const copilotStatusQuery = resourceQuery<CopilotStatusResult>(Methods.COPILOT_STATUS, {});
const SLOT_CHAT_MODE_FIELD = viewChoiceField<SlotWorkspaceViewModePreference>(
  'slotChatMode',
  'auto',
  ['auto', 'timeline', 'native', 'terminal'],
);

export function useSlotWorkspaceController() {
  const {
    id: routeId,
    slotId: routeSlotId,
    runId: routeRunId,
    recipeRun: routeRecipeRunId,
    artifact: routeArtifactPath,
    mode: routeMode,
    workspace,
    decisionKind,
  } = useLocalSearchParams<{
    id?: string | string[];
    slotId?: string | string[];
    runId?: string | string[];
    recipeRun?: string | string[];
    artifact?: string | string[];
    mode?: string | string[];
    workspace?: string | string[];
    decisionKind?: string | string[];
  }>();
  const id = routeParamString(routeId ?? routeSlotId).trim();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const focused = useSafeIsFocused();
  const slot = useFleetStore((s) => s.fleet?.slots.find((sl) => sl.slot === id));
  const client = useConnectionStore((s) => s.client);
  const gatewayUrl = useConnectionStore((s) => s.gatewayUrl);
  const principalId = useConnectionStore((s) => s.principalId);
  const authorityEpoch = useConnectionStore((s) => s.authorityEpoch);
  const artifactAuthHeaders = useConnectionStore((s) => s.activeProfileHttpAuthHeaders);
  const workspaceKey = getResourceWorkspaceKey();
  const authorityScope = `${authorityEpoch}:${workspaceKey}`;
  const nativeOwner = useMemo(() => {
    void principalId;
    return getResourceNativeOwnerId();
  }, [principalId]);
  const requestedRunId = routeParamString(routeRunId).trim();
  const requestedRecipeRunId = routeParamString(routeRecipeRunId).trim();
  const requestedArtifactPath = routeParamString(routeArtifactPath).trim();
  const workspaceRouteContext = useMemo(
    () =>
      workspaceRouteContextParams(
        routeParamString(workspace),
        routeParamString(decisionKind),
        'slot',
      ),
    [decisionKind, workspace],
  );

  const historyQuery = useMemo(
    () =>
      id
        ? resourceQuery<SlotRunHistoryResult>(Methods.RUN_SLOT_HISTORY, { slotId: id, limit: 8 })
        : undefined,
    [id],
  );
  const historyObservation = useFocusedRetainedQuery(historyQuery, focused, authorityScope);
  const slotHistory = historyObservation.data?.runs ?? emptyHistory;
  const boundRunId = historyObservation.data
    ? (slotHistory.find((entry) => entry.currentForSlot)?.runId ?? null)
    : slot?.currentRunId;
  const workspaceRunId = selectSlotWorkspaceRunId({
    requestedRunId,
    currentRunId: boundRunId,
    history: slotHistory,
  });
  const runQuery = useMemo(
    () =>
      workspaceRunId
        ? resourceQuery<RunGetResult>(Methods.RUN_GET, { runId: workspaceRunId })
        : undefined,
    [workspaceRunId],
  );
  const runObservation = useFocusedRetainedQuery(runQuery, focused, authorityScope);
  const currentRun = runObservation.data?.run ?? null;
  const isPinnedHistorical = Boolean(
    requestedRunId &&
    (boundRunId
      ? requestedRunId !== boundRunId
      : !currentRun || isTerminalRunStatus(currentRun.status)),
  );
  const isActiveRunNow = Boolean(
    !isPinnedHistorical &&
    currentRun &&
    ((boundRunId && currentRun.id === boundRunId) || !isTerminalRunStatus(currentRun.status)),
  );
  const hasKnownWorkerNative = hasDirectWorkerNativeTarget({
    slot,
    run: currentRun,
    isActiveRun: isActiveRunNow,
  });
  // Bound standalone session discovery to the slot's single execution node, and skip entirely
  // when the slot/run already carries a native worker binding, on pinned historical views, or
  // when the slot has no checkout path.
  const slotExecutionNodeId = resolveSlotExecutionNodeId(slot);
  const observeStandaloneNative = Boolean(
    focused &&
    nativeOwner &&
    slotExecutionNodeId &&
    !hasKnownWorkerNative &&
    !isPinnedHistorical &&
    slot?.repo?.trim(),
  );
  const nativeSessionsQuery = useMemo(
    () =>
      observeStandaloneNative && nativeOwner && slotExecutionNodeId
        ? nativeObservationQuery<NativeSessionListResult>(
            Methods.NATIVE_SESSION_LIST,
            { executionNodeId: slotExecutionNodeId },
            nativeOwner,
          )
        : undefined,
    [nativeOwner, observeStandaloneNative, slotExecutionNodeId],
  );
  const liveNativeSessions = useResourceQuery(nativeSessionsQuery);
  const liveCopilotStatus = useResourceQuery(
    observeStandaloneNative ? copilotStatusQuery : undefined,
  );
  // Pause observation on blur without discarding the last verified standalone session snapshot
  // for this authority, so pushing Full Run or Gate Review never unmounts Chat underneath.
  const retainedNativeRef = useRef<{
    scope: string;
    sessions: NativeSessionInfo[];
    copilot: { sessionId: string; executionNodeId?: string } | null;
  }>({ scope: authorityScope, sessions: emptyNativeSessions, copilot: null });
  if (retainedNativeRef.current.scope !== authorityScope) {
    retainedNativeRef.current = {
      scope: authorityScope,
      sessions: emptyNativeSessions,
      copilot: null,
    };
  }
  if (observeStandaloneNative && liveNativeSessions.data) {
    retainedNativeRef.current.sessions = liveNativeSessions.data.sessions;
  }
  if (observeStandaloneNative && liveCopilotStatus.data) {
    retainedNativeRef.current.copilot = liveCopilotStatus.data.session?.nativeSession ?? null;
  }
  const standaloneNativeSessions = observeStandaloneNative
    ? (liveNativeSessions.data?.sessions ?? retainedNativeRef.current.sessions)
    : retainedNativeRef.current.sessions;
  const copilotNativeSession = observeStandaloneNative
    ? (liveCopilotStatus.data?.session?.nativeSession ?? retainedNativeRef.current.copilot)
    : retainedNativeRef.current.copilot;
  const progressQuery = useMemo(() => {
    const target = taskProgressRequestForRun(currentRun);
    return target ? resourceQuery<TaskProgressResult>(Methods.TASK_PROGRESS, target) : undefined;
  }, [currentRun?.id, currentRun?.slotId, currentRun?.reviewWorkspace?.workspaceId]);
  const progressObservation = useFocusedRetainedQuery(progressQuery, focused, authorityScope);
  const taskProgress = progressObservation.data ?? null;
  const progressReadError = readErrorMessage(progressObservation, heldConnectionCurrent());
  const taskProgressError = progressReadError
    ? `Task progress unavailable: ${progressReadError}`
    : null;
  const recipeQuery = useMemo(
    () =>
      workspaceRunId
        ? resourceQuery<RunRecipeRunsForRunResult>(Methods.RUN_RECIPE_RUNS_FOR_RUN, {
            runId: workspaceRunId,
          })
        : undefined,
    [workspaceRunId],
  );
  const recipeObservation = useFocusedRetainedQuery(recipeQuery, focused, authorityScope);
  const currentRecipeRuns = recipeObservation.data?.recipeRuns ?? emptyRecipes;
  const currentRecipeRunsLoaded = Boolean(recipeObservation.data);
  const familyQuery = useMemo(
    () =>
      currentRun?.familyId
        ? resourceQuery<FamilyObservabilityGetResult>(Methods.FAMILY_OBSERVABILITY_GET, {
            familyId: currentRun.familyId,
            project: currentRun.project,
          })
        : undefined,
    [currentRun?.familyId, currentRun?.project],
  );
  const familyObservation = useFocusedRetainedQuery(familyQuery, focused, authorityScope);
  const familySnapshot = familyObservation.data?.snapshot ?? null;
  const selectionScope = JSON.stringify([workspaceKey, id, workspaceRunId, requestedRecipeRunId]);
  const [recipeSelection, setRecipeSelection] = useState<{ scope: string; id: string | null }>();
  const selectedRecipeRunId =
    requestedRecipeRunId === DECISION_EVIDENCE_RECIPE_RUN_PARAM
      ? null
      : resolveRecipeRunSelection(
          currentRecipeRuns,
          recipeSelection?.scope === selectionScope ? recipeSelection.id : requestedRecipeRunId,
          recipeObservation.data?.selectedRecipeRunId,
        );
  const setSelectedRecipeRunId = (next: string | null) =>
    setRecipeSelection({ scope: selectionScope, id: next });
  const slotWorkerProgressActive = isSlotWorkerProgressActive(slot);
  const taskProgressTrackingActive = slotWorkerProgressActive || isWorkerProgressActive(currentRun);
  const activeTaskProgress = effectiveTaskProgressForRun(currentRun, taskProgress?.structured);
  const shouldShowTaskProgress =
    Boolean(activeTaskProgress?.totalSteps) && taskProgressTrackingActive;
  const fallbackTaskProgress = taskProgressTrackingActive
    ? fallbackTaskProgressSummary(currentRun, slot)
    : null;
  const [navLayout, setNavLayout] = useState<WorkspaceStickyNavLayout | null>(null);
  const [stickyNavVisible, setStickyNavVisibleState] = useState(false);
  const scrollRef = useRef<ScrollViewInstance>(null);
  const stickyNavVisibleRef = useRef(false);
  const scrollY = useSharedValue(0);
  const workspaceRecipeRunId =
    requestedRecipeRunId === DECISION_EVIDENCE_RECIPE_RUN_PARAM
      ? DECISION_EVIDENCE_RECIPE_RUN_PARAM
      : (selectedRecipeRunId ?? requestedRecipeRunId) || null;

  const setStickyNavVisible = useCallback((visible: boolean) => {
    if (stickyNavVisibleRef.current === visible) return;
    stickyNavVisibleRef.current = visible;
    setStickyNavVisibleState(visible);
  }, []);
  const stickyThreshold = workspaceStickyNavThreshold(navLayout);
  const scrollHandler = useAnimatedScrollHandler({
    onScroll: (event) => {
      scrollY.value = event.contentOffset.y;
    },
  });
  const stickyNavStyle = useAnimatedStyle(() => {
    const progress = interpolate(
      scrollY.value,
      [stickyThreshold, stickyThreshold + 40],
      [0, 1],
      Extrapolation.CLAMP,
    );
    return {
      opacity: progress,
      transform: [
        {
          translateY: interpolate(progress, [0, 1], [-8, 0], Extrapolation.CLAMP),
        },
      ],
    };
  }, [stickyThreshold]);

  useAnimatedReaction(
    () => scrollY.value > stickyThreshold + 8,
    (visible, previous) => {
      if (visible !== previous) runOnJS(setStickyNavVisible)(visible);
    },
    [setStickyNavVisible, stickyThreshold],
  );

  const rememberNavLayout = useCallback((event: LayoutChangeEvent) => {
    const { y, height } = event.nativeEvent.layout;
    setNavLayout({ y, height });
  }, []);

  const openLiveTerminal = () => {
    if (!id) return;
    router.push({
      pathname: '/workspace/slot/[slotId]/terminal',
      params: {
        slotId: id,
        ...targetWorkspaceRouteContextParams('terminal', workspaceRouteContext.decisionKind),
        details: '1',
        ...(workspaceRunId ? { runId: workspaceRunId } : {}),
        ...(workspaceRecipeRunId ? { recipeRun: workspaceRecipeRunId } : {}),
        ...(requestedArtifactPath ? { artifact: requestedArtifactPath } : {}),
      },
    });
  };
  const currentRecipeArtifactCount = currentRecipeRuns.reduce(
    (sum, group) => sum + artifactsForRecipeRun(group).length,
    0,
  );
  const currentRecipeAvailable = currentRecipeRunsLoaded
    ? currentRecipeArtifactCount > 0
    : undefined;
  const currentArtifactCount = currentRun ? extractRunArtifactManifest(currentRun).length : null;
  const primaryDecision = selectPrimaryWorkspaceDecision(currentRun);
  const readyDecision = selectReadyWorkspaceDecision(currentRun);
  const reviewGateDecision = selectReviewGateWorkspaceDecision(currentRun);
  const retroDecision = selectRetrospectiveWorkspaceDecision(currentRun);
  const navFamilySummary = summarizeSlotFamilyContext(familySnapshot);
  const currentWorkspaceGates = currentRun ? summarizeSlotWorkspaceGates(currentRun) : [];
  const currentReadyGate =
    currentWorkspaceGates.find((gate) => gate.label === 'Ready workspace') ?? null;
  const currentReviewGate =
    currentWorkspaceGates.find(
      (gate) => gate.label === 'Review workspace' || gate.label === 'No-change review',
    ) ?? null;
  const currentRetroSummary = currentRun ? summarizeSlotWorkspaceRetro(currentRun) : null;
  const currentDiffAvailable = currentRun
    ? hasRunWorkspaceDiff(currentRun, currentWorkspaceGates[0] ?? null)
    : undefined;
  const currentAcceptance = useRunAcceptance(client, currentRun, {
    ...(selectedRecipeRunId
      ? { recipeRunId: selectedRecipeRunId }
      : primaryDecision?.payload?.kind === 'ready'
        ? { decisionId: primaryDecision.id }
        : {}),
  });
  const currentEvidenceModel = currentAcceptance.evidenceModel;
  const currentCompareTarget = currentRun
    ? selectSlotCompareTarget({
        runArtifacts: extractRunArtifactManifest(currentRun),
        recipeRuns: currentRecipeRuns,
        selectedRecipeRunId,
        evidenceModel: currentEvidenceModel,
      })
    : null;
  const workspaceNavProps = {
    dense: true,
    current: workspaceNavCurrentForRoute('slot', workspaceRouteContext.workspace),
    decisionId: primaryDecision?.id ?? null,
    decisionKind: workspaceDecisionKind(primaryDecision),
    routeWorkspace: workspaceRouteContext.workspace,
    routeDecisionKind: workspaceRouteContext.decisionKind,
    readyDecisionId: readyDecision?.id ?? null,
    reviewDecisionId: reviewGateDecision?.id ?? null,
    retroDecisionId: retroDecision?.id ?? null,
    readyMeta: workspaceGateNavMeta(currentReadyGate),
    reviewMeta: workspaceGateNavMeta(currentReviewGate),
    retroMeta: workspaceRetroNavMeta(currentRetroSummary),
    familyRetrospectiveCount: navFamilySummary?.retrospectives,
    pendingFamilyRetrospectiveCount: navFamilySummary?.pendingRetrospectives,
    familyId: currentRun?.familyId,
    project: currentRun?.project,
    prNumber: currentRun?.prNumber,
    prRepo: prRepoFromWorkspaceSource(currentRun, currentRun?.prNumber ?? null),
    recipeRunId: workspaceRecipeRunId,
    recipeAvailable: currentRecipeAvailable,
    recipeArtifactCount: currentRecipeRunsLoaded ? currentRecipeArtifactCount : null,
    diffAvailable: currentDiffAvailable,
    artifactCount: currentArtifactCount,
    visualPairCount: currentCompareTarget?.pairCount ?? 0,
    compareArtifactPath: currentCompareTarget?.artifactPath ?? null,
    compareRecipeRunId: currentCompareTarget?.recipeRunId,
    artifactPath: requestedArtifactPath || null,
    slotId: slot?.slot ?? id ?? '',
    runId: currentRun?.id ?? workspaceRunId,
  };

  const unifiedHudModel = useMemo(
    () =>
      buildUnifiedSlotHudModel({
        slotId: slot?.slot ?? id,
        slot,
        run: currentRun,
        boundRunId,
        requestedRunId,
        runLoading: Boolean(runQuery && runObservation.status === 'loading' && !currentRun),
        recipeRuns: currentRecipeRuns,
        selectedRecipeRunId,
        activeTaskProgress,
        standaloneSessions: standaloneNativeSessions,
        copilotNativeSession,
      }),
    [
      activeTaskProgress,
      boundRunId,
      copilotNativeSession,
      currentRecipeRuns,
      currentRun,
      id,
      requestedRunId,
      runObservation.status,
      runQuery,
      selectedRecipeRunId,
      slot,
      standaloneNativeSessions,
    ],
  );

  // Store explicit Timeline/Chat/Terminal toggle in shared view state (default `'auto'` omits itself).
  const [storedModePreference, setStoredModePreference] = useViewChoice(SLOT_CHAT_MODE_FIELD);
  const baseViewMode = resolveSlotWorkspaceViewMode(unifiedHudModel, { routeMode });
  const conversationMode = resolveSlotWorkspaceViewMode(unifiedHudModel, {
    routeMode,
    preference: storedModePreference,
  });
  const setConversationMode = useCallback(
    (nextMode: SlotWorkspaceViewMode) => {
      setStoredModePreference(nextMode === baseViewMode ? 'auto' : nextMode);
    },
    [baseViewMode, setStoredModePreference],
  );

  const [inspectorState, setInspectorState] = useState<{
    open: boolean;
    tab: SlotInspectorTab;
  }>(() => ({
    open: Boolean(requestedArtifactPath),
    tab: requestedArtifactPath ? 'slot-controls' : unifiedHudModel.defaultSheetTab,
  }));

  // Auto-open the inspector when arriving via an explicit `?artifact=...` link (once per path).
  const openedArtifactRef = useRef<string>(requestedArtifactPath);
  useEffect(() => {
    if (!requestedArtifactPath || openedArtifactRef.current === requestedArtifactPath) return;
    openedArtifactRef.current = requestedArtifactPath;
    setInspectorState({ open: true, tab: 'slot-controls' });
  }, [requestedArtifactPath]);

  // Defer the 10 historical run/recipe queries until the inspector's Slot tab is actually visible.
  const {
    historyRecipeRunIds,
    historyRecipeQueries,
    historyRunQueries,
    historyRecipes,
    historyRuns,
    historyRecipeEvidence,
    historyRunVisualEvidence,
  } = useSlotHistoryEvidenceQueries({
    enabled: focused && inspectorState.open && inspectorState.tab === 'slot-controls',
    slotHistory,
    workspaceRunId,
    gatewayUrl,
  });
  const readObservations = [
    { observation: historyObservation, label: 'slot history' },
    { observation: runObservation, label: 'slot run' },
    { observation: progressObservation, label: 'task progress' },
    { observation: recipeObservation, label: 'slot recipe inventory' },
    { observation: familyObservation, label: 'family' },
    ...historyRecipes.map((observation) => ({ observation, label: 'run history evidence' })),
    ...historyRuns.map((observation) => ({ observation, label: 'history run' })),
  ];
  const retryRead = async () => {
    const cache = getResourceCache();
    const queries: Array<ResourceQuery<unknown> | undefined> = [
      historyQuery,
      runQuery,
      progressQuery,
      recipeQuery,
      familyQuery,
      ...historyRecipeQueries,
      ...historyRunQueries,
    ];
    await Promise.all(
      queries
        .filter((query) => query && (cache?.peek ? cache.peek(query) : cache?.read(query))?.error)
        .map((query) => cache?.retry(query!)),
    );
  };
  const frame = useRef({
    focused,
    ac4SlotId: id,
    ac4Slot: slot,
    ac4ProgressQuery: progressQuery,
    ac4Progress: progressObservation,
    ac4RenderedProgress: shouldShowTaskProgress ? activeTaskProgress : undefined,
    ac4ProgressShown: shouldShowTaskProgress,
    run: currentRun,
    recipes: recipeObservation,
    history: historyObservation,
    historyRecipes,
    historyRuns,
    historyRunIds: historyRecipeRunIds,
  });
  frame.current = {
    focused,
    ac4SlotId: id,
    ac4Slot: slot,
    ac4ProgressQuery: progressQuery,
    ac4Progress: progressObservation,
    ac4RenderedProgress: shouldShowTaskProgress ? activeTaskProgress : undefined,
    ac4ProgressShown: shouldShowTaskProgress,
    run: currentRun,
    recipes: recipeObservation,
    history: historyObservation,
    historyRecipes,
    historyRuns,
    historyRunIds: historyRecipeRunIds,
  };
  useEffect(() => {
    if (__DEV__ && workspaceRunId)
      return observeNativeSlotFrame('slot', workspaceRunId, () => frame.current);
  }, [workspaceRunId]);

  const openInspector = useCallback(
    (tab?: SlotInspectorTab) => {
      const candidate = tab ?? unifiedHudModel.defaultSheetTab;
      const resolvedTab = unifiedHudModel.availableSheetTabs.includes(candidate)
        ? candidate
        : unifiedHudModel.defaultSheetTab;
      setInspectorState({ open: true, tab: resolvedTab });
    },
    [unifiedHudModel.availableSheetTabs, unifiedHudModel.defaultSheetTab],
  );

  const closeInspector = useCallback(() => {
    setInspectorState((current) => (current.open ? { ...current, open: false } : current));
  }, []);

  const setInspectorTab = useCallback((tab: SlotInspectorTab) => {
    setInspectorState((current) => ({ ...current, tab }));
  }, []);

  const openBlockedAlert = useCallback(
    (_alert: UnifiedSlotBlockedAlert) => {
      openInspector(
        unifiedHudModel.availableSheetTabs.includes('gate')
          ? 'gate'
          : unifiedHudModel.defaultSheetTab,
      );
    },
    [openInspector, unifiedHudModel.availableSheetTabs, unifiedHudModel.defaultSheetTab],
  );

  const switchToLiveSlot = useCallback(() => {
    const targetSlotId = slot?.slot ?? id;
    if (!targetSlotId) return;
    router.replace({
      pathname: '/workspace/slot/[slotId]/slot',
      params: {
        slotId: targetSlotId,
        ...(boundRunId
          ? { runId: boundRunId, ...decisionEvidenceRouteParams(currentRun, boundRunId) }
          : {}),
      },
    });
  }, [boundRunId, currentRun, id, router, slot?.slot]);

  const startRunOnSlot = useCallback(() => {
    const targetSlotId = slot?.slot ?? id;
    if (!targetSlotId) return;
    const details = [slot?.project, slot?.branch ? `branch ${slot.branch}` : null]
      .filter(Boolean)
      .join(', ');
    const draft = details
      ? `Start a run on slot ${targetSlotId} (${details}).`
      : `Start a run on slot ${targetSlotId}.`;
    router.push(
      copilotHandoffRoute(draft, companionCopilotWorkspaceKey(useConnectionStore.getState())),
    );
  }, [id, router, slot?.branch, slot?.project, slot?.slot]);

  const liveCaptureSessionScope = unifiedHudModel.nativeTarget
    ? [
        unifiedHudModel.nativeTarget.executionNodeId,
        unifiedHudModel.nativeTarget.sessionId,
        unifiedHudModel.nativeTarget.leaseId ?? '',
        unifiedHudModel.nativeTarget.generation ?? '',
      ].join(':')
    : '';

  const liveSlotCapture = useSlotLiveScreenshot({
    slotId: slot?.slot ?? id,
    runId: unifiedHudModel.runId,
    sessionScope: liveCaptureSessionScope,
    enabled: !unifiedHudModel.pinnedHistoricalRun,
  });

  const openFullTimeline = useCallback(() => {
    if (!currentRun) return;
    router.push({
      pathname: '/workspace/run/[runId]/timeline',
      params: {
        runId: currentRun.id,
        recipeRun: selectedRecipeRunId ?? DECISION_EVIDENCE_RECIPE_RUN_PARAM,
      },
    });
  }, [currentRun, router, selectedRecipeRunId]);

  return {
    insets,
    router,
    id,
    slot,
    workspaceRunId,
    boundRunId,
    workspaceRecipeRunId,
    requestedArtifactPath,
    workspaceRouteContext,
    taskProgressError,
    currentRun,
    runObservation,
    progressObservation,
    historyObservation,
    recipeObservation,
    retryRead,
    currentRecipeRuns,
    currentRecipeRunsLoaded,
    currentEvidenceModel,
    familySnapshot,
    selectedRecipeRunId,
    slotHistory,
    historyRecipeEvidence,
    historyRunVisualEvidence,
    readObservations,
    navLayout,
    stickyNavVisible,
    scrollRef,
    scrollHandler,
    stickyNavStyle,
    rememberNavLayout,
    shouldShowTaskProgress,
    activeTaskProgress,
    fallbackTaskProgress,
    workspaceNavProps,
    gatewayUrl,
    artifactAuthHeaders,
    setSelectedRecipeRunId,
    openLiveTerminal,
    openFullTimeline,
    unifiedHudModel,
    conversationMode,
    setConversationMode,
    inspectorOpen: inspectorState.open,
    inspectorTab: inspectorState.tab,
    openInspector,
    closeInspector,
    setInspectorTab,
    openBlockedAlert,
    startRunOnSlot,
    switchToLiveSlot,
    liveSlotCapture,
  };
}
