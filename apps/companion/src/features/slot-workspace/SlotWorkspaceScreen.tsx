import React, { useCallback, useEffect, useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { baseStyles, colors, fonts, spacing } from '../../lib/theme';
import { useWatchlistStore } from '../../store/watchlist';
import { isRunInWatchlist } from '../../store/watchlist-model';
import { NativeConversation } from '../native-conversation/NativeConversation';
import { ResolvedTerminal } from '../terminal/ResolvedTerminal';
import {
  useSetSlotWorkspaceHeaderRight,
  useSlotWorkspaceTabs,
} from '../workspace-shared/slot-workspace-tabs';

import { SlotInspectorSheet } from './components/SlotInspectorSheet';
import { SlotRunHud } from './components/SlotRunHud';
import { SlotTimelineOverview } from './components/SlotTimelineOverview';
import { slotWorkspaceStyles as styles } from './styles/slot-workspace.styles';
import {
  availableSlotWorkspaceViewModes,
  type SlotWorkspaceViewMode,
} from './unified-slot-hud-model';
import { useSlotWorkspaceController } from './use-slot-workspace-controller';

const VIEW_MODE_META: Record<SlotWorkspaceViewMode, { label: string; testID: string }> = {
  timeline: { label: 'Timeline', testID: 'companion-slot-mode-timeline' },
  native: { label: 'Chat', testID: 'companion-slot-mode-native' },
  terminal: { label: 'Terminal', testID: 'companion-slot-mode-terminal' },
};

export function SlotConversationModeSwitch({
  mode,
  availableModes = ['native', 'terminal'],
  onSelectMode,
}: {
  mode: SlotWorkspaceViewMode;
  availableModes?: readonly SlotWorkspaceViewMode[];
  onSelectMode: (mode: SlotWorkspaceViewMode) => void;
}) {
  return (
    <View
      testID="companion-slot-mode-switch"
      accessibilityRole="tablist"
      style={unifiedStyles.modeSwitch}
    >
      {availableModes.map((item) => {
        const meta = VIEW_MODE_META[item];
        const active = mode === item;
        return (
          <Pressable
            key={item}
            testID={meta.testID}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            style={[unifiedStyles.modeSwitchPill, active && unifiedStyles.modeSwitchPillActive]}
            onPress={() => onSelectMode(item)}
          >
            <Text
              numberOfLines={1}
              style={[unifiedStyles.modeSwitchText, active && unifiedStyles.modeSwitchTextActive]}
            >
              {meta.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export default function SlotWorkspaceScreen() {
  const {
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
    retryRead,
    readObservations,
    currentRecipeRuns,
    currentRecipeRunsLoaded,
    currentEvidenceModel,
    familySnapshot,
    selectedRecipeRunId,
    slotHistory,
    historyRecipeEvidence,
    historyRunVisualEvidence,
    shouldShowTaskProgress,
    activeTaskProgress,
    fallbackTaskProgress,
    gatewayUrl,
    artifactAuthHeaders,
    setSelectedRecipeRunId,
    openLiveTerminal,
    openFullTimeline,
    unifiedHudModel,
    conversationMode,
    setConversationMode,
    inspectorOpen,
    inspectorTab,
    openInspector,
    closeInspector,
    setInspectorTab,
    openBlockedAlert,
    startRunOnSlot,
    switchToLiveSlot,
    liveSlotCapture,
  } = useSlotWorkspaceController();

  const watchlistItems = useWatchlistStore((s) => s.items);
  const toggleRunWatch = useWatchlistStore((s) => s.toggleRunWatch);
  const activeRunId = unifiedHudModel.mode === 'active' ? unifiedHudModel.runId : null;
  const activeRunWatched = activeRunId ? isRunInWatchlist(watchlistItems, activeRunId) : false;
  const handleToggleActiveRunWatch = useCallback(() => {
    if (!activeRunId) return;
    toggleRunWatch({
      runId: activeRunId,
      slotId: slot?.slot ?? id,
      title: unifiedHudModel.runTitle ?? currentRun?.ticketOrPr ?? activeRunId,
      project: currentRun?.project ?? slot?.project,
    });
  }, [
    activeRunId,
    currentRun?.project,
    currentRun?.ticketOrPr,
    id,
    slot?.project,
    slot?.slot,
    toggleRunWatch,
    unifiedHudModel.runTitle,
  ]);

  const insideSlotWorkspaceTabs = useSlotWorkspaceTabs();
  const setHeaderRight = useSetSlotWorkspaceHeaderRight();
  const availableViewModes = useMemo(
    () => availableSlotWorkspaceViewModes(unifiedHudModel),
    [unifiedHudModel],
  );
  const showModeSwitch = availableViewModes.length >= 2;

  const modeSwitchElement = useMemo(
    () =>
      showModeSwitch ? (
        <SlotConversationModeSwitch
          mode={conversationMode}
          availableModes={availableViewModes}
          onSelectMode={setConversationMode}
        />
      ) : null,
    [availableViewModes, conversationMode, setConversationMode, showModeSwitch],
  );

  useEffect(() => {
    if (!insideSlotWorkspaceTabs) return;
    setHeaderRight(modeSwitchElement);
    return () => setHeaderRight(null);
  }, [insideSlotWorkspaceTabs, modeSwitchElement, setHeaderRight]);

  const terminalSelector = useMemo(() => {
    const slotId = slot?.slot ?? id;
    const forceSlotShell =
      unifiedHudModel.nativeTarget?.source === 'run-context' ||
      unifiedHudModel.nativeTarget?.source === 'slot-context';
    return {
      slotId,
      ...(unifiedHudModel.mode === 'active' && unifiedHudModel.runId
        ? { runId: unifiedHudModel.runId }
        : {}),
      ...(forceSlotShell ? { shell: true } : {}),
    };
  }, [
    id,
    slot?.slot,
    unifiedHudModel.mode,
    unifiedHudModel.nativeTarget?.source,
    unifiedHudModel.runId,
  ]);

  const nativeConversationParams = useMemo(() => {
    const target = unifiedHudModel.nativeTarget;
    if (!target) return null;
    return {
      sessionId: target.sessionId,
      executionNodeId: target.executionNodeId,
      ...(target.runId ? { runId: target.runId } : {}),
      ...(target.contextId ? { contextId: target.contextId } : {}),
      ...(target.leaseId ? { leaseId: target.leaseId } : {}),
      ...(target.generation ? { generation: target.generation } : {}),
    };
  }, [unifiedHudModel.nativeTarget]);

  const inTimelineMode =
    conversationMode === 'timeline' && unifiedHudModel.mode === 'active' && Boolean(currentRun);
  const inNativeMode = conversationMode === 'native' && Boolean(nativeConversationParams);
  const activeLiveSlotCapture = !unifiedHudModel.pinnedHistoricalRun ? liveSlotCapture : undefined;
  const onCaptureLiveScreen = activeLiveSlotCapture
    ? () => {
        void activeLiveSlotCapture.captureNow();
      }
    : undefined;

  if (!slot && !currentRun) {
    return (
      <View style={[baseStyles.container, styles.center, { paddingBottom: insets.bottom }]}>
        <Text style={baseStyles.textSecondary}>Slot details unavailable</Text>
        <ResourceReadStatus observation={runObservation} label="slot run" />
      </View>
    );
  }

  return (
    <View testID="companion-screen-slot-workspace" style={baseStyles.container}>
      {!insideSlotWorkspaceTabs && modeSwitchElement ? (
        <View style={unifiedStyles.inlineModeBar}>{modeSwitchElement}</View>
      ) : null}

      <SlotRunHud
        model={unifiedHudModel}
        inspectorOpen={inspectorOpen}
        onOpenInspector={openInspector}
        onPressBlockedAlert={openBlockedAlert}
        onStartRun={startRunOnSlot}
        onSwitchToLiveSlot={switchToLiveSlot}
        onCaptureScreen={onCaptureLiveScreen}
        capturingScreen={Boolean(activeLiveSlotCapture?.capturing)}
        watched={activeRunWatched}
        onToggleWatch={activeRunId ? handleToggleActiveRunWatch : undefined}
      />

      {!inNativeMode && activeLiveSlotCapture?.unavailableReason ? (
        <View testID="companion-slot-capture-error" style={unifiedStyles.captureErrorBanner}>
          <Text style={unifiedStyles.captureErrorText}>
            {activeLiveSlotCapture.unavailableReason}
          </Text>
          {unifiedHudModel.availableSheetTabs.includes('evidence') ? (
            <Pressable
              testID="companion-slot-capture-error-evidence"
              accessibilityRole="button"
              accessibilityLabel="Open slot evidence"
              style={unifiedStyles.captureErrorAction}
              onPress={() => {
                activeLiveSlotCapture.dismissError();
                openInspector('evidence');
              }}
            >
              <Text style={unifiedStyles.captureErrorActionText}>Evidence</Text>
            </Pressable>
          ) : null}
          <Pressable
            testID="companion-slot-capture-error-dismiss"
            accessibilityRole="button"
            accessibilityLabel="Dismiss screenshot error"
            style={unifiedStyles.captureErrorDismiss}
            onPress={activeLiveSlotCapture.dismissError}
          >
            <Text style={unifiedStyles.captureErrorDismissText}>×</Text>
          </Pressable>
        </View>
      ) : null}

      <ResourceReadStatus
        observations={readObservations}
        collapseWhenIdle
        onRetry={() => void retryRead()}
        retryLabel="Retry slot run reads"
      />

      <View testID="companion-slot-conversation-viewport" style={unifiedStyles.conversationBody}>
        {inTimelineMode && currentRun ? (
          <SlotTimelineOverview
            model={unifiedHudModel}
            run={currentRun}
            currentEvidenceModel={currentEvidenceModel}
            shouldShowTaskProgress={shouldShowTaskProgress}
            activeTaskProgress={activeTaskProgress}
            fallbackTaskProgress={fallbackTaskProgress}
            onSelectViewMode={setConversationMode}
            onOpenInspector={openInspector}
            onPressBlockedAlert={openBlockedAlert}
            onOpenFullTimeline={openFullTimeline}
          />
        ) : inNativeMode && nativeConversationParams ? (
          <NativeConversation
            key={`${nativeConversationParams.executionNodeId}:${nativeConversationParams.sessionId}:${nativeConversationParams.leaseId ?? ''}`}
            embedded
            bottomSafeArea
            hideRunProgressStrip
            hideWatchToggle
            suppressSharedViewSelection
            forceReadOnly={unifiedHudModel.pinnedHistoricalRun}
            params={nativeConversationParams}
            liveSlotCapture={activeLiveSlotCapture}
            onOpenSlotEvidence={
              unifiedHudModel.availableSheetTabs.includes('evidence')
                ? () => openInspector('evidence')
                : undefined
            }
          />
        ) : unifiedHudModel.pinnedHistoricalRun ? (
          <View
            testID="companion-slot-historical-readonly"
            style={[unifiedStyles.historicalPanel, { paddingBottom: insets.bottom + spacing.xl }]}
          >
            <Text style={unifiedStyles.historicalEyebrow}>Historical run · read-only</Text>
            <Text style={unifiedStyles.historicalTitle}>
              {unifiedHudModel.runTitle ?? unifiedHudModel.runId ?? 'Pinned run'}
            </Text>
            <Text style={unifiedStyles.historicalBody}>
              This link is pinned to an earlier run on {slot?.slot ?? id}. Live terminal input stays
              closed so a newer run on this slot is never substituted.
            </Text>
            <View style={unifiedStyles.historicalActions}>
              <Pressable
                testID="companion-slot-historical-inspect"
                accessibilityRole="button"
                style={unifiedStyles.historicalPrimaryButton}
                onPress={() => openInspector(unifiedHudModel.defaultSheetTab)}
              >
                <Text style={unifiedStyles.historicalPrimaryText}>Inspect Run</Text>
              </Pressable>
              <Pressable
                testID="companion-slot-historical-live-slot"
                accessibilityRole="button"
                style={unifiedStyles.historicalSecondaryButton}
                onPress={switchToLiveSlot}
              >
                <Text style={unifiedStyles.historicalSecondaryText}>Switch to Live Slot →</Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <ResolvedTerminal
            selector={terminalSelector}
            embedded
            suppressSharedViewSelection
            autoReinit={unifiedHudModel.mode === 'active'}
          />
        )}
      </View>

      <SlotInspectorSheet
        visible={inspectorOpen}
        activeTab={inspectorTab}
        onSelectTab={setInspectorTab}
        onClose={closeInspector}
        model={unifiedHudModel}
        slotId={slot?.slot ?? id}
        slot={slot}
        boundRunId={boundRunId}
        currentRun={currentRun}
        currentRecipeRuns={currentRecipeRuns}
        currentRecipeRunsLoaded={currentRecipeRunsLoaded}
        selectedRecipeRunId={selectedRecipeRunId}
        workspaceRecipeRunId={workspaceRecipeRunId}
        currentEvidenceModel={currentEvidenceModel}
        familySnapshot={familySnapshot}
        slotHistory={slotHistory}
        requestedArtifactPath={requestedArtifactPath}
        historyRecipeEvidence={historyRecipeEvidence}
        historyRunVisualEvidence={historyRunVisualEvidence}
        shouldShowTaskProgress={shouldShowTaskProgress}
        activeTaskProgress={activeTaskProgress}
        fallbackTaskProgress={fallbackTaskProgress}
        taskProgressError={taskProgressError}
        workspaceRouteContext={workspaceRouteContext}
        gatewayUrl={gatewayUrl}
        artifactAuthHeaders={artifactAuthHeaders}
        onOpenTerminal={openLiveTerminal}
        onCaptureScreen={onCaptureLiveScreen}
        capturingScreen={Boolean(activeLiveSlotCapture?.capturing)}
        terminalLiveSlotCapture={inNativeMode ? undefined : activeLiveSlotCapture}
        onSelectRecipeRun={(recipeRunId) => {
          setSelectedRecipeRunId(recipeRunId);
          router.setParams({
            id,
            ...workspaceRouteContext,
            ...(workspaceRunId ? { runId: workspaceRunId } : {}),
            recipeRun: recipeRunId ?? undefined,
          });
        }}
      />
    </View>
  );
}

const unifiedStyles = StyleSheet.create({
  conversationBody: {
    flex: 1,
    minHeight: 0,
  },
  captureErrorBanner: {
    alignItems: 'center',
    backgroundColor: colors.statusWarn + '16',
    borderBottomColor: colors.statusWarn + '55',
    borderBottomWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs + 2,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  captureErrorText: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: fonts.sizeXs,
    lineHeight: 16,
  },
  captureErrorAction: {
    backgroundColor: colors.bgCard,
    borderColor: colors.accent + '66',
    borderRadius: 6,
    borderWidth: 1,
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
  },
  captureErrorActionText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  captureErrorDismiss: {
    paddingHorizontal: spacing.xs,
    paddingVertical: 2,
  },
  captureErrorDismissText: {
    color: colors.textMuted,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  inlineModeBar: {
    alignItems: 'flex-end',
    backgroundColor: colors.bgSurface,
    borderBottomColor: colors.bgCardHover,
    borderBottomWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  modeSwitch: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: 999,
    borderWidth: 1,
    flexDirection: 'row',
    padding: 2,
  },
  modeSwitchPill: {
    borderRadius: 999,
    paddingHorizontal: spacing.sm + 1,
    paddingVertical: 3,
  },
  modeSwitchPillActive: {
    backgroundColor: colors.accent,
  },
  modeSwitchText: {
    color: colors.textSecondary,
    fontSize: 11,
    fontWeight: '800',
  },
  modeSwitchTextActive: {
    color: '#ffffff',
  },
  historicalPanel: {
    alignItems: 'center',
    flex: 1,
    gap: spacing.md,
    justifyContent: 'center',
    paddingHorizontal: spacing.xl,
  },
  historicalEyebrow: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    textTransform: 'uppercase',
  },
  historicalTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeLg,
    fontWeight: '800',
    textAlign: 'center',
  },
  historicalBody: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    lineHeight: 20,
    textAlign: 'center',
  },
  historicalActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.md,
    justifyContent: 'center',
    marginTop: spacing.sm,
  },
  historicalPrimaryButton: {
    backgroundColor: colors.accent,
    borderRadius: 999,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  historicalPrimaryText: {
    color: '#ffffff',
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  historicalSecondaryButton: {
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  historicalSecondaryText: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
});
