import { Ionicons } from '@expo/vector-icons';
import type { FlashListRef } from '@shopify/flash-list';
import { useRouter } from 'expo-router';
import React, {
  createContext,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { type GestureResponderEvent, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  cancelledRunSlotHold,
  isTerminalRunStatus,
  type MachineHealth,
  type Run,
  type RunListRow,
  type SlotStatus,
} from '@farmslot/protocol';

import {
  CollapsibleHeaderBar,
  CollapsibleLargeTitle,
  CollapsibleSubBar,
  createAnimatedFlashList,
} from '../../components/CollapsibleHeader';
import { FilterEmptyState } from '../../components/FilterEmptyState';
import { HeaderFilterButton } from '../../components/HeaderFilterButton';
import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { RunTitle } from '../../components/RunTitle';
import { ScrollJumpControls } from '../../components/ScrollJumpControls';
import { LivePulseDot } from '../../components/ui/LivePulseDot';
import { ScalePressable } from '../../components/ui/ScalePressable';
import { useCollapsibleHeaderScroll } from '../../components/use-collapsible-header-scroll';
import { withViewState } from '../../components/view-state';
import { type FleetStatusFilter } from '../../features/fleet/fleet-filter-model';
import { FleetMachineHeader } from '../../features/fleet/FleetMachineHeader';
import { FleetRecoveryControl } from '../../features/fleet/FleetRecoveryControl';
import { FleetRepairWorktrees } from '../../features/fleet/FleetRepairWorktrees';
import { FleetSummaryControls } from '../../features/fleet/FleetSummaryControls';
import { type FleetListItem, useFleetListData } from '../../features/fleet/use-fleet-list-data';
import { useFleetRepairWorktrees } from '../../features/fleet/use-fleet-repair-worktrees';
import { NodeSourceStatusDisclosure } from '../../features/sources/SourceStatusSection';
import { CancelledRunSlotRelease } from '../../features/workspace-shared/CancelledRunSlotRelease';
import { DECISION_EVIDENCE_RECIPE_RUN_PARAM } from '../../lib/artifact-url';
import {
  buildCompanionMachineCopilotDraft,
  companionCopilotWorkspaceKey,
  copilotHandoffRoute,
} from '../../lib/copilot-handoff';
import { nativeFleetQuery } from '../../lib/gateway-run-sync';
import { triggerSelectionHaptic } from '../../lib/haptics';
import { usePersistentFlag } from '../../lib/held-connection';
import { getResourceCache } from '../../lib/resource-cache';
import { runDisplayTitle } from '../../lib/run-display';
import { useSafeIsFocused } from '../../lib/safe-navigation-focus';
import {
  baseStyles,
  colors,
  fonts,
  lifecycleColor,
  radii,
  spacing,
  tabularNums,
} from '../../lib/theme';
import { useConnectionStore } from '../../store/connection';
import { useFilterStore } from '../../store/filters';
import { useFleetStore } from '../../store/fleet';
import { useHeldConnection } from '../../store/held-connection';
import { useRunStore } from '../../store/runs';

const FleetLiveFocusContext = createContext(true);

const SlotCard = React.memo(function SlotCard({
  slot,
  contextRun,
  contextRunId,
}: {
  slot: SlotStatus;
  contextRun: Run | RunListRow | null;
  contextRunId: string | null;
}) {
  const router = useRouter();
  const focused = useContext(FleetLiveFocusContext);
  const activeSlotRunId =
    slot.currentRunId ??
    (contextRun && !isTerminalRunStatus(contextRun.status) ? contextRun.id : null);
  const hasNativeContext = Boolean(slot.agentContexts && slot.agentContexts.length > 0);
  const showChatAction = Boolean(activeSlotRunId || hasNativeContext || slot.lifecycle === 'busy');
  const showTerminalAction = Boolean(contextRunId || slot.lifecycle === 'busy');

  const openRun = (event: GestureResponderEvent) => {
    event.stopPropagation();
    if (!activeSlotRunId) return;
    triggerSelectionHaptic();
    router.push({
      pathname: '/run/[id]',
      params: { id: activeSlotRunId },
    });
  };

  const openChat = (event: GestureResponderEvent) => {
    event.stopPropagation();
    triggerSelectionHaptic();
    router.push({
      pathname: '/workspace/slot/[slotId]/slot',
      params: {
        slotId: slot.slot,
        mode: 'chat',
        ...(activeSlotRunId
          ? {
              runId: activeSlotRunId,
              recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
            }
          : {}),
      },
    });
  };

  const openTerminal = (event: GestureResponderEvent) => {
    event.stopPropagation();
    triggerSelectionHaptic();
    router.push({
      pathname: '/workspace/slot/[slotId]/terminal',
      params: {
        slotId: slot.slot,
        details: '1',
        ...(contextRunId
          ? {
              runId: contextRunId,
              recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
            }
          : {}),
      },
    });
  };

  const cancelledHold = cancelledRunSlotHold(slot);
  const displayTitle = contextRun
    ? runDisplayTitle(contextRun)
    : { title: slot.currentTicketOrPr ?? slot.branch, subtitle: slot.branch };

  return (
    <Pressable
      style={styles.slotCard}
      onPress={() =>
        router.push({
          pathname: '/workspace/slot/[slotId]/slot',
          params: {
            slotId: slot.slot,
            ...(activeSlotRunId
              ? {
                  runId: activeSlotRunId,
                  recipeRun: DECISION_EVIDENCE_RECIPE_RUN_PARAM,
                }
              : {}),
          },
        })
      }
    >
      <View style={styles.slotHeader}>
        <View style={{ flex: 1 }}>
          <Text style={styles.slotId}>{slot.slot}</Text>
          {displayTitle.title && displayTitle.title !== slot.slot ? (
            <RunTitle
              style={baseStyles.textSecondary}
              title={contextRun ? runDisplayTitle(contextRun, Infinity).title : displayTitle.title}
            />
          ) : null}
          {displayTitle.subtitle && displayTitle.subtitle !== displayTitle.title ? (
            <Text style={styles.slotSubtitle} numberOfLines={1}>
              {displayTitle.subtitle}
            </Text>
          ) : null}
        </View>
        <View style={styles.slotRight}>
          {slot.taskPhase && (
            <Text style={styles.taskPhase} numberOfLines={1}>
              {slot.taskPhase}
            </Text>
          )}
          <View
            style={[
              styles.lifecycleBadge,
              { backgroundColor: lifecycleColor(slot.lifecycle) + '28' },
            ]}
          >
            <LivePulseDot
              color={lifecycleColor(slot.lifecycle)}
              active={focused && slot.lifecycle === 'busy'}
              size={6}
            />
            <Text style={[styles.lifecycleText, { color: lifecycleColor(slot.lifecycle) }]}>
              {slot.lifecycle}
            </Text>
          </View>
        </View>
      </View>
      {activeSlotRunId || showChatAction || showTerminalAction ? (
        <View style={styles.quickActionRow}>
          {activeSlotRunId ? (
            <Pressable
              testID={`fleet-slot-run-${slot.slot}`}
              accessibilityRole="button"
              accessibilityLabel={`Open run for ${slot.slot}`}
              style={styles.quickActionChip}
              onPress={openRun}
              hitSlop={6}
            >
              <Ionicons name="pulse-outline" size={12} color={colors.accent} />
              <Text style={styles.quickActionText}>Run</Text>
            </Pressable>
          ) : null}
          {showChatAction ? (
            <Pressable
              testID={`fleet-slot-chat-${slot.slot}`}
              accessibilityRole="button"
              accessibilityLabel={`Open chat for ${slot.slot}`}
              style={styles.quickActionChip}
              onPress={openChat}
              hitSlop={6}
            >
              <Ionicons name="chatbubble-outline" size={12} color={colors.accent} />
              <Text style={styles.quickActionText}>Chat</Text>
            </Pressable>
          ) : null}
          {showTerminalAction ? (
            <Pressable
              testID={`fleet-slot-terminal-${slot.slot}`}
              accessibilityRole="button"
              accessibilityLabel={`Open terminal for ${slot.slot}`}
              style={styles.quickActionChip}
              onPress={openTerminal}
              hitSlop={6}
            >
              <Ionicons name="terminal-outline" size={12} color={colors.accent} />
              <Text style={styles.quickActionText}>Terminal</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <FleetRecoveryControl slot={slot} />
      {cancelledHold ? <CancelledRunSlotRelease hold={cancelledHold} /> : null}
      {slot.taskStepProgress != null && slot.taskStepProgress > 0 && (
        <View style={styles.progressTrack}>
          <View
            style={[styles.progressFill, { width: `${Math.round(slot.taskStepProgress * 100)}%` }]}
          />
        </View>
      )}
    </Pressable>
  );
});

const AnimatedFleetList = createAnimatedFlashList<FleetListItem>();

function FleetScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const focused = useSafeIsFocused();
  const rawFleet = useFleetStore((s) => s.fleet);
  const observation = useFleetStore((s) => s.observation);
  const runs = useRunStore((s) => s.runs);
  const connected = useHeldConnection();
  const authorityEpoch = useConnectionStore((s) => s.authorityEpoch);
  const filters = useFilterStore((s) => s.filters);
  const clearFilters = useFilterStore((s) => s.clearAll);
  const hasGlobalFilters = filters.projects.length > 0 || filters.machines.length > 0;

  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [statusFilter, setStatusFilter] = useState<FleetStatusFilter>('all');
  const [showDisabled, setShowDisabled] = useState(false);
  const repairWorktrees = useFleetRepairWorktrees();

  const {
    fleet,
    scopedSlots,
    fleetCounts,
    listItems,
    stickyHeaderIndices,
    hasAnyFilter,
    hasGlobalFilters: latchedGlobalFilters,
  } = useFleetListData({
    focused,
    authorityEpoch,
    fleet: rawFleet,
    runs,
    filters,
    hasGlobalFilters,
    deferredQuery,
    statusFilter,
    showDisabled,
    repairWorktreeHosts: repairWorktrees.hosts,
  });
  // The gateway marks a snapshot stale after its freshness threshold; a restart or one slow
  // check is routine, so only staleness that persists past the shared grace is shown.
  const fleetStale = usePersistentFlag(Boolean(fleet?.stale));

  const openMachineCopilot = useCallback(
    (machine: MachineHealth) => {
      router.push(
        copilotHandoffRoute(
          buildCompanionMachineCopilotDraft(machine),
          companionCopilotWorkspaceKey(useConnectionStore.getState()),
        ),
      );
    },
    [router],
  );

  const summaryText = useMemo(() => {
    // Offline, the connection banner says so; the summary stays empty.
    if (!fleet) return connected ? 'Loading fleet…' : '';
    const suffix = latchedGlobalFilters ? ` (filtered from ${fleet.slots.length})` : '';
    return `${fleetCounts.busy} working · ${fleetCounts.ready} ready · ${fleetCounts.total} active${suffix}`;
  }, [
    fleet,
    fleetCounts.busy,
    fleetCounts.ready,
    fleetCounts.total,
    latchedGlobalFilters,
    connected,
  ]);

  const listRef = useRef<FlashListRef<FleetListItem>>(null);
  const [measuredSubBarHeight, setMeasuredSubBarHeight] = useState(112);
  const collapsibleScroll = useCollapsibleHeaderScroll({
    subBarHeight: fleet && listItems.length > 0 ? measuredSubBarHeight : 0,
    searchQuery: query,
  });
  const {
    scrollY,
    contentHeight,
    viewportHeight,
    scrollHandler,
    onContentSizeChange,
    onLayout,
    onTitleLayout,
    reset,
  } = collapsibleScroll;

  useEffect(() => {
    if (listItems.length === 0) reset();
  }, [listItems.length, reset]);

  const scrollToTop = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: true });
  }, []);

  const scrollToBottom = useCallback(() => {
    listRef.current?.scrollToEnd({ animated: true });
  }, []);

  const clearAllFleetFilters = useCallback(() => {
    setQuery('');
    setStatusFilter('all');
    if (hasGlobalFilters) clearFilters();
  }, [clearFilters, hasGlobalFilters]);

  const toggleDisabledSlots = useCallback(() => {
    setShowDisabled((value) => !value);
  }, []);

  const renderItem = useCallback(
    ({ item }: { item: FleetListItem }) => {
      if (item.type === 'header') {
        return (
          <FleetMachineHeader
            title={item.title}
            count={item.count}
            machineHealth={item.machineHealth}
            onAskCopilot={openMachineCopilot}
          />
        );
      }
      if (item.type === 'repair-worktrees') {
        return (
          <FleetRepairWorktrees
            host={item.host}
            pruning={repairWorktrees.pruning}
            {...(repairWorktrees.failure ? { failure: repairWorktrees.failure } : {})}
            onPrune={repairWorktrees.prune}
          />
        );
      }
      if (item.type === 'sources') return <NodeSourceStatusDisclosure nodeId={item.nodeId} />;
      if (item.type === 'disabled-toggle') {
        return (
          <ScalePressable
            testID="companion-fleet-disabled-toggle"
            accessibilityRole="button"
            accessibilityState={{ expanded: item.expanded }}
            haptic="selection"
            scaleTo={0.98}
            style={styles.disabledToggleRow}
            onPress={toggleDisabledSlots}
          >
            <View style={styles.disabledToggleLeft}>
              <Ionicons
                name={item.expanded ? 'chevron-down' : 'chevron-forward'}
                size={15}
                color={colors.textMuted}
              />
              <Text style={styles.disabledToggleText}>Disabled slots ({item.count})</Text>
            </View>
            <Text style={styles.disabledToggleHint}>{item.expanded ? 'Hide' : 'Show'}</Text>
          </ScalePressable>
        );
      }
      return (
        <SlotCard slot={item.slot} contextRun={item.contextRun} contextRunId={item.contextRunId} />
      );
    },
    [openMachineCopilot, repairWorktrees, toggleDisabledSlots],
  );

  const subBarOverlay = listItems.length > 0;

  const listHeader = useMemo(
    () => (
      <View style={styles.listHeader}>
        <CollapsibleLargeTitle
          title="Fleet"
          subtitle={summaryText || undefined}
          scrollY={scrollY}
          onLayout={onTitleLayout}
        />
        {fleet && subBarOverlay ? <View style={{ height: measuredSubBarHeight }} /> : null}
        <FleetRecoveryControl slots={scopedSlots} />
      </View>
    ),
    [fleet, measuredSubBarHeight, onTitleLayout, scopedSlots, scrollY, subBarOverlay, summaryText],
  );

  return (
    <View testID="companion-screen-fleet" collapsable={false} style={baseStyles.container}>
      <CollapsibleHeaderBar
        title="Fleet"
        scrollY={scrollY}
        alwaysShowTitle={!fleet}
        rightSlot={<HeaderFilterButton />}
        onPressTitle={fleet ? scrollToTop : undefined}
        searchTrigger={fleet && subBarOverlay ? collapsibleScroll.searchTrigger : undefined}
      />
      <ResourceReadStatus
        observation={observation}
        label="fleet"
        notice={fleetStale ? 'Fleet source stale' : null}
        onRetry={() => void getResourceCache()?.retry(nativeFleetQuery)}
        retryLabel="Retry reading fleet"
        collapseWhenIdle
      />
      {!fleet ? (
        <View style={[styles.content, { paddingBottom: spacing.lg + insets.bottom }]}>
          {summaryText ? <Text style={styles.summaryText}>{summaryText}</Text> : null}
        </View>
      ) : (
        <View style={styles.listViewport}>
          <CollapsibleSubBar
            scroll={collapsibleScroll}
            maxHeight={measuredSubBarHeight}
            onMeasuredHeight={setMeasuredSubBarHeight}
            overlay={listItems.length > 0}
          >
            <FleetSummaryControls
              counts={fleetCounts}
              query={query}
              onChangeQuery={setQuery}
              statusFilter={statusFilter}
              onChangeStatusFilter={setStatusFilter}
              search={collapsibleScroll.search}
            />
          </CollapsibleSubBar>
          {/* FlashList v2 self-measures rows; the current API has no estimatedItemSize prop. */}
          <FleetLiveFocusContext.Provider value={focused}>
            <AnimatedFleetList
              ref={listRef}
              data={listItems}
              getItemType={(item) => item.type}
              keyExtractor={(item) =>
                item.type === 'header'
                  ? `header:${item.title}`
                  : item.type === 'sources'
                    ? `sources:${item.nodeId}`
                    : item.type === 'repair-worktrees'
                      ? `repair-worktrees:${item.host.machine}`
                      : item.type === 'disabled-toggle'
                        ? 'disabled-toggle'
                        : `slot:${item.slot.slot}`
              }
              renderItem={renderItem}
              stickyHeaderIndices={stickyHeaderIndices}
              onScroll={scrollHandler}
              onContentSizeChange={onContentSizeChange}
              onLayout={onLayout}
              scrollEventThrottle={16}
              keyboardDismissMode="on-drag"
              keyboardShouldPersistTaps="handled"
              ListHeaderComponent={listHeader}
              contentContainerStyle={[
                styles.listContent,
                { paddingBottom: styles.listContent.paddingBottom + insets.bottom },
              ]}
              ListEmptyComponent={
                hasAnyFilter ? (
                  <FilterEmptyState
                    message="No slots match the current search or filters."
                    onClear={clearAllFleetFilters}
                  />
                ) : (
                  <Text style={baseStyles.textSecondary}>No slots found</Text>
                )
              }
              ListFooterComponent={
                <View
                  testID="companion-screen-fleet-end"
                  accessible
                  collapsable={false}
                  accessibilityLabel="End of Fleet"
                  style={styles.captureEndMarker}
                />
              }
            />
          </FleetLiveFocusContext.Provider>
          <ScrollJumpControls
            scrollY={scrollY}
            contentHeight={contentHeight}
            viewportHeight={viewportHeight}
            onScrollToTop={scrollToTop}
            onScrollToBottom={scrollToBottom}
            hasTabBar
          />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  captureEndMarker: { height: 1 },
  listViewport: { flex: 1, overflow: 'hidden' },
  listHeader: {
    paddingTop: spacing.xs,
  },
  summaryText: {
    ...tabularNums,
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    textAlign: 'center',
  },
  content: {
    flex: 1,
    padding: spacing.lg,
    justifyContent: 'center',
    alignItems: 'center',
  },
  listContent: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.xxl,
  },
  slotCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    padding: spacing.lg,
    marginBottom: spacing.md,
  },
  slotHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
  },
  slotRight: {
    alignItems: 'flex-end',
    gap: spacing.xs,
  },
  slotId: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '600',
  },
  slotSubtitle: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    marginTop: 2,
  },
  taskPhase: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
  },
  lifecycleBadge: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs + 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: radii.sm,
  },
  lifecycleText: {
    fontSize: fonts.sizeXs,
    fontWeight: '600',
  },
  quickActionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginTop: spacing.sm + 2,
  },
  quickActionChip: {
    alignItems: 'center',
    backgroundColor: colors.accent + '18',
    borderColor: colors.accent + '66',
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs + 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 1,
  },
  quickActionText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  disabledToggleRow: {
    alignItems: 'center',
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: spacing.md,
    marginTop: spacing.xs,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  disabledToggleLeft: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  disabledToggleText: {
    ...tabularNums,
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  disabledToggleHint: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  progressTrack: {
    height: 3,
    backgroundColor: colors.bgInput,
    borderRadius: 2,
    marginTop: spacing.md,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    backgroundColor: colors.accent,
    borderRadius: 2,
  },
});

export default withViewState(FleetScreen);
