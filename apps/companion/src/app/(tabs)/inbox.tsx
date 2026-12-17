import type { FlashListRef } from '@shopify/flash-list';
import { useRouter } from 'expo-router';
import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';

import type { PendingDecision } from '@farmslot/protocol';
import { KIND_COLORS } from '@farmslot/theme';

import {
  CollapsibleHeaderBar,
  CollapsibleLargeTitle,
  CollapsibleSubBar,
  createAnimatedFlashList,
  useCollapsibleHeaderScroll,
} from '../../components/CollapsibleHeader';
import { FilterEmptyState } from '../../components/FilterEmptyState';
import { HeaderFilterButton } from '../../components/HeaderFilterButton';
import { InlineSearchInput } from '../../components/InlineSearchInput';
import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { RunTitle } from '../../components/RunTitle';
import { RunWorkspaceNav } from '../../components/RunWorkspaceNav';
import { ScrollJumpControls } from '../../components/ScrollJumpControls';
import { withViewState } from '../../components/view-state';
import {
  selectInboxSlotFilterSignatures,
  useInboxListData,
} from '../../features/inbox/use-inbox-list-data';
import { useResourceQuery } from '../../hooks/useResourceQuery';
import { DECISION_EVIDENCE_RECIPE_RUN_PARAM } from '../../lib/artifact-url';
import { buildDecisionCardViewModel } from '../../lib/decision-card-model';
import { getResourceNativeOwnerId } from '../../lib/resource-cache';
import { useSafeIsFocused } from '../../lib/safe-navigation-focus';
import * as ns from '../../lib/sessions-screen';
import { baseStyles, colors, fonts, radii, spacing } from '../../lib/theme';
import { decisionWorkspaceRouteParams } from '../../lib/workspace-navigation';
import { useConnectionStore } from '../../store/connection';
import { useDecisionStore } from '../../store/decisions';
import { useFilterStore } from '../../store/filters';
import { useFleetStore } from '../../store/fleet';
import { useHeldConnection } from '../../store/held-connection';

const AnimatedInboxList = createAnimatedFlashList<PendingDecision>();

const DecisionCard = React.memo(function DecisionCard({ decision }: { decision: PendingDecision }) {
  const router = useRouter();
  const card = useMemo(() => buildDecisionCardViewModel(decision), [decision]);
  const {
    presentation,
    toneColor,
    diff,
    workspaceTarget,
    workspaceOpenLabel,
    diffArtifactPath,
    visualPairs,
    displayTitle,
    fullTitle,
    createdTimeLabel,
    decisionMeta,
  } = card;

  const openReviewWorkspace = useCallback(() => {
    router.push({
      pathname: '/decision/[id]',
      params: {
        id: decision.id,
        ...decisionWorkspaceRouteParams(presentation.kind),
        ...(presentation.runId ? { runId: presentation.runId } : {}),
      },
    });
  }, [decision.id, presentation.runId, router]);

  return (
    <View style={[styles.decisionCard, { borderLeftColor: toneColor }]}>
      <View style={styles.cardHeader}>
        <View
          style={[
            styles.kindBadge,
            {
              backgroundColor: (KIND_COLORS[presentation.kind] ?? toneColor) + '25',
            },
          ]}
        >
          <Text style={[styles.kindText, { color: KIND_COLORS[presentation.kind] ?? toneColor }]}>
            {presentation.kindLabel}
          </Text>
        </View>
        <Text style={styles.timeText}>{createdTimeLabel}</Text>
      </View>
      <RunTitle style={styles.decisionTitle} title={fullTitle} />
      {displayTitle.subtitle ? (
        <Text style={styles.decisionSubtitle} numberOfLines={1}>
          {displayTitle.subtitle}
        </Text>
      ) : null}
      <Text style={baseStyles.textSecondary} numberOfLines={3}>
        {presentation.summary || decision.description}
      </Text>
      <View style={styles.metaRow}>
        <Text style={baseStyles.textMuted} numberOfLines={1}>
          {presentation.ticketOrPr ?? presentation.runId ?? 'Standalone decision'}
        </Text>
        {presentation.slotId && <Text style={baseStyles.textMuted}>{presentation.slotId}</Text>}
      </View>
      <View style={styles.signalRow}>
        {presentation.highlights.slice(0, 3).map((item) => (
          <View key={`${item.label}-${item.value}`} style={styles.signalChip}>
            <Text style={styles.signalText}>
              {item.label}: {item.value}
            </Text>
          </View>
        ))}
        {diff && (
          <View style={styles.signalChip}>
            <Text style={styles.signalText}>{diff}</Text>
          </View>
        )}
      </View>
      <View style={styles.actionsRow}>
        {presentation.actions.map((action) => (
          <View key={action.id} style={styles.actionChip}>
            <Text style={styles.actionText}>Action: {action.label}</Text>
          </View>
        ))}
      </View>
      <Pressable style={styles.primaryWorkspaceButton} onPress={openReviewWorkspace}>
        <Text style={styles.primaryWorkspaceText}>{workspaceOpenLabel}</Text>
      </Pressable>
      <View style={styles.workspaceShortcutBlock}>
        <Text style={styles.workspaceShortcutTitle}>Workspace shortcuts</Text>
        <RunWorkspaceNav
          dense
          current={workspaceTarget}
          decisionId={decision.id}
          decisionKind={presentation.kind}
          readyDecisionId={workspaceTarget === 'ready' ? decision.id : null}
          reviewDecisionId={workspaceTarget === 'review' ? decision.id : null}
          retroDecisionId={workspaceTarget === 'retro' ? decision.id : null}
          readyMeta={workspaceTarget === 'ready' ? decisionMeta : null}
          reviewMeta={workspaceTarget === 'review' ? decisionMeta : null}
          retroMeta={workspaceTarget === 'retro' ? decisionMeta : null}
          familyId={presentation.familyId}
          project={presentation.project}
          prNumber={presentation.prNumber}
          prRepo={presentation.repo}
          recipeRunId={presentation.runId ? DECISION_EVIDENCE_RECIPE_RUN_PARAM : null}
          artifactPath={diffArtifactPath}
          slotId={presentation.terminalSlotId ?? presentation.slotId}
          runId={presentation.runId}
          diffAvailable={Boolean(diffArtifactPath || diff)}
          artifactCount={presentation.artifactManifest.length}
          visualPairCount={visualPairs.length}
          compareArtifactPath={visualPairs[0]?.after.path ?? null}
        />
      </View>
    </View>
  );
});

/** Nothing is said before the first read answers. */
function noDecisionsText(connected: boolean, loaded: boolean): string | null {
  if (!connected) return 'Connect to gateway to see decisions';
  return loaded ? 'No pending decisions' : null;
}

function InboxWaitingSessions({ focused }: { focused: boolean }) {
  const router = useRouter();
  const filters = useFilterStore((s) => s.filters);
  const slots = useFleetStore((s) => s.fleet?.slots);
  const query = useConnectionStore((s) =>
    ns.standaloneListQueryForPrincipal(s.principalId, getResourceNativeOwnerId),
  );
  const native = useResourceQuery(focused ? query : undefined).data?.sessions;
  const copilot = useResourceQuery(focused ? ns.INBOX_COPILOT_STATUS_QUERY : undefined).data
    ?.session;
  const waiting = ns.inboxWaitingSessions(native, filters, copilot, slots);
  if (!waiting.length) return null;
  return (
    <View
      testID="inbox-waiting-sessions"
      style={[styles.workspaceShortcutBlock, styles.waitingBox]}
    >
      <Text style={styles.waitingMeta}>Waiting Chat Sessions ({waiting.length})</Text>
      {waiting.map((s) => (
        <Pressable
          key={`${s.executionNodeId}:${s.id}`}
          testID={`inbox-waiting-session-${s.id}`}
          style={styles.metaRow}
          onPress={() => router.push(ns.nativeSessionHref(s))}
        >
          <Text style={baseStyles.textPrimary} numberOfLines={1}>
            {s.name?.trim() || ns.nativeSessionTitle(s)}
          </Text>
          <Text style={styles.waitingMeta}>{s.executionNodeId} · Open</Text>
        </Pressable>
      ))}
    </View>
  );
}

function InboxScreen() {
  const insets = useSafeAreaInsets();
  const focused = useSafeIsFocused();
  const decisions = useDecisionStore((s) => s.decisions);
  const observation = useDecisionStore((s) => s.observation);
  const connected = useHeldConnection();
  const authorityEpoch = useConnectionStore((s) => s.authorityEpoch);
  const filters = useFilterStore((s) => s.filters);
  const clearFilters = useFilterStore((s) => s.clearAll);
  const slotFilterSignatures = useFleetStore(
    useShallow((s) => selectInboxSlotFilterSignatures(s.fleet?.slots)),
  );
  const hasFilters = filters.projects.length > 0 || filters.machines.length > 0;
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const hasSearchQuery = searchQuery.trim().length > 0;
  const hasDeferredSearchQuery = deferredSearchQuery.trim().length > 0;

  const { scopedDecisions, filteredDecisions } = useInboxListData({
    focused,
    authorityEpoch,
    decisions,
    filters,
    slotFilterSignatures,
    deferredSearchQuery,
  });

  const showSearchBar = scopedDecisions.length > 0 || hasSearchQuery;
  const listRef = useRef<FlashListRef<PendingDecision>>(null);
  const [measuredSubBarHeight, setMeasuredSubBarHeight] = useState(52);
  const {
    scrollY,
    subBarOffset,
    contentHeight,
    viewportHeight,
    scrollHandler,
    onContentSizeChange,
    onLayout,
    reset,
  } = useCollapsibleHeaderScroll({
    subBarHeight: showSearchBar && filteredDecisions.length > 0 ? measuredSubBarHeight : 0,
  });

  useEffect(() => {
    if (filteredDecisions.length === 0) reset();
  }, [filteredDecisions.length, reset]);

  const scrollToTop = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: true });
  }, []);

  const scrollToBottom = useCallback(() => {
    listRef.current?.scrollToEnd({ animated: true });
  }, []);

  const renderDecision = useCallback(
    ({ item }: { item: PendingDecision }) => <DecisionCard decision={item} />,
    [],
  );

  const listHeader = useMemo(
    () => (
      <View>
        {showSearchBar && filteredDecisions.length > 0 ? (
          <View style={{ height: measuredSubBarHeight }} />
        ) : null}
        <CollapsibleLargeTitle
          title="Inbox"
          subtitle={`${filteredDecisions.length} pending decision${filteredDecisions.length === 1 ? '' : 's'}`}
          scrollY={scrollY}
        />
      </View>
    ),
    [filteredDecisions.length, measuredSubBarHeight, scrollY, showSearchBar],
  );

  return (
    <View testID="companion-screen-inbox" collapsable={false} style={baseStyles.container}>
      <CollapsibleHeaderBar
        title="Inbox"
        scrollY={scrollY}
        alwaysShowTitle={filteredDecisions.length === 0}
        rightSlot={<HeaderFilterButton />}
        onPressTitle={filteredDecisions.length > 0 ? scrollToTop : undefined}
      />
      <ResourceReadStatus observation={observation} label="decisions" collapseWhenIdle />
      <View style={styles.listViewport}>
        <InboxWaitingSessions focused={focused} />
        {showSearchBar ? (
          <CollapsibleSubBar
            subBarOffset={subBarOffset}
            maxHeight={measuredSubBarHeight}
            onMeasuredHeight={setMeasuredSubBarHeight}
            overlay={filteredDecisions.length > 0}
          >
            <View style={styles.searchSubBar}>
              <InlineSearchInput
                testID="companion-review-search"
                value={searchQuery}
                onChangeText={setSearchQuery}
                placeholder="Search decisions, tickets, slots, runs…"
              />
            </View>
          </CollapsibleSubBar>
        ) : null}
        {filteredDecisions.length === 0 ? (
          hasDeferredSearchQuery ? (
            <FilterEmptyState
              message="No pending decisions match the current search."
              onClear={() => setSearchQuery('')}
              style={{ flex: 1, paddingBottom: insets.bottom }}
            />
          ) : connected && hasFilters ? (
            <FilterEmptyState
              message="No pending decisions match the active filters."
              onClear={clearFilters}
              style={{ flex: 1, paddingBottom: insets.bottom }}
            />
          ) : (
            <View style={[styles.emptyContainer, { paddingBottom: insets.bottom }]}>
              <Text style={baseStyles.textSecondary}>
                {noDecisionsText(connected, observation.data !== undefined)}
              </Text>
            </View>
          )
        ) : (
          // FlashList v2 self-measures items; the current API has no estimatedItemSize prop.
          <>
            <AnimatedInboxList
              ref={listRef}
              data={filteredDecisions}
              getItemType={(decision) => decision.type}
              keyExtractor={(d) => d.id}
              renderItem={renderDecision}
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
              ListFooterComponent={
                <View
                  testID="companion-screen-inbox-end"
                  accessible
                  collapsable={false}
                  accessibilityLabel="End of Decision inbox"
                  style={styles.captureEndMarker}
                />
              }
            />
            <ScrollJumpControls
              scrollY={scrollY}
              contentHeight={contentHeight}
              viewportHeight={viewportHeight}
              onScrollToTop={scrollToTop}
              onScrollToBottom={scrollToBottom}
              hasTabBar
            />
          </>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  captureEndMarker: { height: 1 },
  listViewport: { flex: 1, overflow: 'hidden' },
  searchSubBar: {
    paddingBottom: spacing.sm + 2,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.xs + 2,
  },
  emptyContainer: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  listContent: { padding: spacing.lg, paddingBottom: spacing.xxxl },
  decisionCard: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.md,
    padding: spacing.xl,
    marginBottom: spacing.md,
    borderLeftWidth: 3,
    borderLeftColor: colors.statusWarn,
  },
  cardHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: spacing.md,
  },
  kindBadge: {
    borderRadius: 4,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  kindText: {
    fontSize: fonts.sizeXs,
    fontWeight: '800',
    textTransform: 'uppercase',
  },
  timeText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
  },
  runSummaryTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeLg,
    fontWeight: '900',
    marginBottom: spacing.sm,
  },
  decisionTitle: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
    marginBottom: spacing.xs,
  },
  decisionSubtitle: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
    marginBottom: spacing.sm,
  },
  metaRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: spacing.md,
    marginTop: spacing.sm,
  },
  signalRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginTop: spacing.lg,
  },
  signalChip: {
    backgroundColor: colors.bgInput,
    borderRadius: 4,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  signalText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
  },
  actionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.md,
    marginTop: spacing.lg,
  },
  actionChip: {
    backgroundColor: colors.bgInput,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderRadius: 999,
  },
  actionText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  primaryWorkspaceButton: {
    alignItems: 'center',
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    marginTop: spacing.lg,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  primaryWorkspaceText: {
    color: '#fff',
    fontSize: fonts.sizeSm,
    fontWeight: '900',
  },
  workspaceShortcutBlock: {
    backgroundColor: colors.accent + '10',
    borderColor: colors.accent + '33',
    borderRadius: radii.md,
    borderWidth: 1,
    marginTop: spacing.md,
    padding: spacing.md,
  },
  workspaceShortcutTitle: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    marginBottom: spacing.sm,
    textTransform: 'uppercase',
  },
  waitingBox: { borderColor: colors.statusWarn + '55', marginHorizontal: spacing.lg },
  waitingMeta: { color: colors.statusWarn, fontSize: fonts.sizeXs, fontWeight: '800' },
});

export default withViewState(InboxScreen);
