import { Ionicons } from '@expo/vector-icons';
import type { FlashListRef } from '@shopify/flash-list';
import React, { useCallback, useMemo, useRef } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Switch, Text, View } from 'react-native';

import {
  AFK_MODE_DEFAULTS,
  type BacklogItem,
  type ParkedRunSummary,
  type QueueItem,
  type RoadmapItem,
  type RunStatus,
  type WorkGraphProjection,
} from '@farmslot/protocol';

import {
  CollapsibleHeaderBar,
  CollapsibleLargeTitle,
  createAnimatedFlashList,
  useCollapsibleHeaderScroll,
} from '../../components/CollapsibleHeader';
import { HeaderFilterButton } from '../../components/HeaderFilterButton';
import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { ScrollJumpControls } from '../../components/ScrollJumpControls';
import { LivePulseDot } from '../../components/ui/LivePulseDot';
import { ScalePressable } from '../../components/ui/ScalePressable';
import { SegmentedControl } from '../../components/ui/SegmentedControl';
import { useShownMarker } from '../../hooks/useShownMarker';
import { colors, fonts, radii, spacing, tabularNums } from '../../lib/theme';

import {
  buildPlanListItems,
  companionParkedCategoryLabel,
  companionRestoreTriggerLabel,
  formatCompanionSpend,
  PLAN_SEGMENTS,
  type PlanListItem,
  planListItemKey,
  type PlanSegment,
} from './plan-model';
import type { usePlanController } from './use-plan-controller';

const STICKY_SEGMENT_INDICES = [0];
const AnimatedPlanList = createAnimatedFlashList<PlanListItem>();
const PLAN_SEGMENT_OPTIONS = PLAN_SEGMENTS.map((seg) => ({
  value: seg.id,
  label: seg.label,
  testID: `companion-plan-segment-${seg.id}`,
}));

const RestoreQueueCard = React.memo(function RestoreQueueCard({
  item,
  busy,
  onOpenRun,
  onCancel,
}: {
  item: QueueItem;
  busy: boolean;
  onOpenRun: (runId: string) => void;
  onCancel: (item: QueueItem) => void;
}) {
  return (
    <View style={[styles.card, styles.restoreCard]}>
      <View style={styles.rowBetween}>
        <Text style={styles.cardHeading} numberOfLines={1}>
          {item.label || item.ticketOrPr}
        </Text>
        <Text style={styles.warnBadge}>{companionRestoreTriggerLabel(item.restoreTrigger)}</Text>
      </View>
      <Text style={styles.meta}>
        {item.project} · {item.restoreRunId ?? item.ticketOrPr} · Priority {item.priority}
      </Text>
      <View style={styles.actionRow}>
        {item.restoreRunId ? (
          <Pressable style={styles.secondaryBtn} onPress={() => onOpenRun(item.restoreRunId!)}>
            <Text style={styles.secondaryBtnText}>Open</Text>
          </Pressable>
        ) : null}
        <Pressable style={styles.secondaryBtn} disabled={busy} onPress={() => onCancel(item)}>
          <Text style={styles.secondaryBtnText}>Cancel</Text>
        </Pressable>
      </View>
    </View>
  );
});

const QueuedDispatchCard = React.memo(function QueuedDispatchCard({
  item,
  busy,
  onOpenGraph,
  onCancel,
}: {
  item: QueueItem;
  busy: boolean;
  onOpenGraph: () => void;
  onCancel: (item: QueueItem) => void;
}) {
  return (
    <View style={styles.card}>
      <View style={styles.rowBetween}>
        <Text style={styles.cardHeading} numberOfLines={1}>
          {item.label || item.ticketOrPr}
        </Text>
        <Text style={styles.badge}>{item.status}</Text>
      </View>
      <Text style={styles.meta}>
        {item.project} · {item.flowType} · Priority {item.priority}
      </Text>
      <View style={styles.actionRow}>
        {item.workGraphId ? (
          <Pressable style={styles.secondaryBtn} onPress={onOpenGraph}>
            <Text style={styles.secondaryBtnText}>Graph</Text>
          </Pressable>
        ) : null}
        <Pressable style={styles.secondaryBtn} disabled={busy} onPress={() => onCancel(item)}>
          <Text style={styles.secondaryBtnText}>Cancel</Text>
        </Pressable>
      </View>
    </View>
  );
});

const ParkedRunCard = React.memo(function ParkedRunCard({
  run,
  busy,
  onRestore,
  onOpenRun,
}: {
  run: ParkedRunSummary;
  busy: boolean;
  onRestore: (run: ParkedRunSummary) => void;
  onOpenRun: (runId: string, status?: RunStatus) => void;
}) {
  return (
    <View style={styles.card}>
      <View style={styles.rowBetween}>
        <Text style={styles.cardHeading} numberOfLines={1}>
          {run.title}
        </Text>
        <Text style={styles.accentBadge}>{companionParkedCategoryLabel(run.category)}</Text>
      </View>
      <Text style={styles.meta}>
        {run.project}
        {run.prNumber ? ` · PR #${run.prNumber}` : ''}
        {run.restorePending ? ' · Restore queued' : ''}
      </Text>
      <View style={styles.actionRow}>
        {!run.restorePending && run.machine ? (
          <Pressable style={styles.primaryBtn} disabled={busy} onPress={() => onRestore(run)}>
            <Text style={styles.primaryBtnText}>Restore</Text>
          </Pressable>
        ) : null}
        <Pressable style={styles.secondaryBtn} onPress={() => onOpenRun(run.runId, run.status)}>
          <Text style={styles.secondaryBtnText}>Open</Text>
        </Pressable>
      </View>
    </View>
  );
});

const BacklogCard = React.memo(function BacklogCard({
  item,
  busy,
  onOpen,
  onMarkReady,
  onEnqueue,
  onOpenGraph,
  onOpenRun,
}: {
  item: BacklogItem;
  busy: boolean;
  onOpen: (id: string) => void;
  onMarkReady: (item: BacklogItem) => void;
  onEnqueue: (item: BacklogItem) => void;
  onOpenGraph: () => void;
  onOpenRun: (runId: string, status?: RunStatus) => void;
}) {
  return (
    <Pressable style={styles.card} onPress={() => onOpen(item.id)}>
      <View style={styles.rowBetween}>
        <Text style={styles.badge}>{item.status}</Text>
        <Text style={styles.meta}>{item.project}</Text>
      </View>
      <Text style={styles.cardHeading} numberOfLines={2}>
        {item.title}
      </Text>
      <View style={styles.actionRow}>
        {item.status === 'candidate' ? (
          <Pressable
            style={styles.secondaryBtn}
            disabled={busy}
            onPress={(e) => {
              e.stopPropagation();
              onMarkReady(item);
            }}
          >
            <Text style={styles.secondaryBtnText}>Mark ready</Text>
          </Pressable>
        ) : null}
        {item.status === 'ready' && !item.workGraphId ? (
          <Pressable
            style={styles.primaryBtn}
            disabled={busy}
            onPress={(e) => {
              e.stopPropagation();
              onEnqueue(item);
            }}
          >
            <Text style={styles.primaryBtnText}>Launch</Text>
          </Pressable>
        ) : null}
        {item.workGraphId ? (
          <Pressable
            style={styles.secondaryBtn}
            onPress={(e) => {
              e.stopPropagation();
              onOpenGraph();
            }}
          >
            <Text style={styles.secondaryBtnText}>View Graph</Text>
          </Pressable>
        ) : null}
        {item.runId ? (
          <Pressable
            style={styles.secondaryBtn}
            onPress={(e) => {
              e.stopPropagation();
              onOpenRun(item.runId!, item.lastObservedRunStatus);
            }}
          >
            <Text style={styles.secondaryBtnText}>Open run</Text>
          </Pressable>
        ) : null}
      </View>
    </Pressable>
  );
});

const WorkGraphCard = React.memo(function WorkGraphCard({
  projection,
  expanded,
  onSelect,
}: {
  projection: WorkGraphProjection;
  expanded: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <View style={styles.card}>
      <Pressable onPress={() => onSelect(projection.graph.id)}>
        <View style={styles.rowBetween}>
          <Text style={styles.cardHeading}>{projection.graph.title}</Text>
          <Text style={styles.badge}>{projection.graph.status}</Text>
        </View>
        <Text style={styles.meta}>
          {projection.graph.project} · {projection.nodes.length} nodes · {projection.edges.length}{' '}
          edges
        </Text>
      </Pressable>
      {expanded ? (
        <View style={styles.graphNodes}>
          {projection.nodes.map((node) => (
            <View key={node.id} style={styles.nodeRow}>
              <Text style={styles.cardHeading}>
                {node.reference?.title ?? node.backlogItemId ?? node.id}
              </Text>
              <Text style={styles.meta}>
                {node.status}
                {node.onFailure ? ` · onFailure:${node.onFailure}` : ''}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
});

const RoadmapCard = React.memo(function RoadmapCard({
  item,
  onOpen,
}: {
  item: RoadmapItem;
  onOpen: (id: string) => void;
}) {
  return (
    <Pressable style={styles.card} onPress={() => onOpen(item.id)}>
      <View style={styles.rowBetween}>
        <Text style={styles.accentBadge}>{item.stage}</Text>
        <Text style={styles.meta}>{item.project}</Text>
      </View>
      <Text style={styles.cardHeading}>{item.title}</Text>
    </Pressable>
  );
});

export default function PlanScreen({ screen }: { screen: ReturnType<typeof usePlanController> }) {
  useShownMarker('companion-screen-plan');
  const { state, actions } = screen;
  const { summary, digest } = state;
  const listRef = useRef<FlashListRef<PlanListItem>>(null);
  const { scrollY, contentHeight, viewportHeight, scrollHandler, onContentSizeChange, onLayout } =
    useCollapsibleHeaderScroll();

  const scrollToTop = useCallback(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: true });
  }, []);

  const scrollToBottom = useCallback(() => {
    listRef.current?.scrollToEnd({ animated: true });
  }, []);

  const listItems = useMemo(
    () =>
      buildPlanListItems({
        segment: state.segment,
        summary,
        backlogItems: state.backlogItems,
        backlogLoading: state.backlogObservation.status === 'loading',
        workGraphs: state.workGraphs,
        graphsLoading: state.graphsObservation.status === 'loading',
        roadmapItems: state.roadmapItems,
        roadmapLoading: state.roadmapObservation.status === 'loading',
      }),
    [
      state.backlogItems,
      state.backlogObservation.status,
      state.graphsObservation.status,
      state.roadmapItems,
      state.roadmapObservation.status,
      state.segment,
      state.workGraphs,
      summary,
    ],
  );

  const { cancelQueueItem, enqueueBacklogItem, markBacklogReady, restoreParkedRun, setSegment } =
    actions;

  const openGraphSegment = useCallback(() => setSegment('graph'), [setSegment]);
  const handleSelectSegment = useCallback(
    (segment: PlanSegment) => setSegment(segment),
    [setSegment],
  );
  const handleCancelQueueItem = useCallback(
    (item: QueueItem) => void cancelQueueItem(item),
    [cancelQueueItem],
  );
  const handleRestoreParkedRun = useCallback(
    (run: ParkedRunSummary) => void restoreParkedRun(run),
    [restoreParkedRun],
  );
  const handleMarkBacklogReady = useCallback(
    (item: BacklogItem) => void markBacklogReady(item),
    [markBacklogReady],
  );
  const handleEnqueueBacklogItem = useCallback(
    (item: BacklogItem) => void enqueueBacklogItem(item),
    [enqueueBacklogItem],
  );

  const listHeader = useMemo(
    () => (
      <View style={styles.headerContent}>
        <CollapsibleLargeTitle title="Plan" scrollY={scrollY} />

        {/* Slot Multiplexer Strip */}
        <View style={styles.stripCard} testID="companion-plan-multiplexer-strip">
          <View style={styles.metricRow}>
            <MetricChip
              label="Active"
              value={`${summary.activeSlots.count}/${summary.totalEnabledSlots}`}
              tone="ok"
            />
            <MetricChip
              label="Restore"
              value={String(summary.restorePending.length)}
              tone={summary.restorePending.length > 0 ? 'warn' : 'muted'}
            />
            <MetricChip
              label="Queued"
              value={String(summary.queuedDispatches.length)}
              tone="accent"
            />
            <MetricChip
              label="Parked 0-slot"
              value={String(summary.parkedRuns.total)}
              tone="muted"
            />
          </View>

          {state.afkMode ? (
            <Text style={styles.afkHint} testID="companion-plan-afk-hint">
              Auto-park {AFK_MODE_DEFAULTS.waitPolicy} · onFailure: {AFK_MODE_DEFAULTS.onFailure} ·
              off-slot reviews
            </Text>
          ) : null}

          {summary.constrainedMachine ? (
            <Text style={styles.constrainedHint}>
              Constrained pool (&lt;= 2 slots): automatic free-slot multiplexing active
            </Text>
          ) : null}

          {summary.activeSlots.items.length > 0 ? (
            <View style={styles.slotPillRow}>
              {summary.activeSlots.items.map((slot) => (
                <ScalePressable
                  key={slot.slotId}
                  haptic="selection"
                  style={styles.slotPill}
                  onPress={() => actions.openSlot(slot.slotId)}
                >
                  <LivePulseDot color={colors.statusOk} active size={6} />
                  <Text style={styles.slotPillName}>{slot.slotId}</Text>
                  <Text style={styles.slotPillTitle} numberOfLines={1}>
                    {slot.title}
                  </Text>
                </ScalePressable>
              ))}
            </View>
          ) : null}
        </View>

        {/* AFK Digest */}
        {digest.hasActivity && !state.digestDismissed ? (
          <View style={styles.digestCard} testID="companion-plan-afk-digest">
            <View style={styles.digestHeader}>
              <Text style={styles.sectionTitle}>AFK Digest ({digest.windowHours}h)</Text>
              <Pressable onPress={actions.dismissDigest}>
                <Text style={styles.linkText}>Dismiss</Text>
              </Pressable>
            </View>
            <Text style={styles.meta}>
              PRs: {digest.prsOpenedCount} · Reviews: {digest.reviewsCompletedCount} · Done:{' '}
              {digest.completedCount} · Failed: {digest.failedCount} · Spend:{' '}
              {formatCompanionSpend(digest.totalRecordedSpendUsd)} · {digest.cleanRunHealth}
            </Text>
            {digest.parkedAwaitingDecision.map((item) => (
              <View
                key={item.runId}
                style={styles.decisionRow}
                testID={`companion-plan-digest-decision-${item.runId}`}
              >
                <View style={styles.flexOne}>
                  <Text style={styles.cardHeading} numberOfLines={1}>
                    {item.title}
                  </Text>
                  <Text style={styles.meta}>
                    {item.project}
                    {item.restorePending ? ' · Restore queued' : ''}
                  </Text>
                </View>
                <Pressable
                  style={styles.primaryBtn}
                  onPress={() => actions.openRun(item.runId, 'needs-decision')}
                >
                  <Text style={styles.primaryBtnText}>Open</Text>
                </Pressable>
                {!item.restorePending && item.machine ? (
                  <Pressable
                    style={styles.secondaryBtn}
                    disabled={state.busyKey === `restore:${item.runId}`}
                    onPress={() => void actions.restoreParkedRun(item)}
                  >
                    <Text style={styles.secondaryBtnText}>Restore</Text>
                  </Pressable>
                ) : null}
              </View>
            ))}
          </View>
        ) : null}

        {state.notice ? <Text style={styles.notice}>{state.notice}</Text> : null}
        {state.error ? <Text style={styles.error}>{state.error}</Text> : null}
      </View>
    ),
    [
      actions,
      digest,
      scrollY,
      state.afkMode,
      state.busyKey,
      state.digestDismissed,
      state.error,
      state.notice,
      summary,
    ],
  );

  const renderItem = useCallback(
    ({ item }: { item: PlanListItem }) => {
      switch (item.kind) {
        case 'segment-bar':
          return (
            <View style={styles.segmentStickyContainer}>
              <SegmentedControl
                options={PLAN_SEGMENT_OPTIONS}
                value={state.segment}
                onChange={handleSelectSegment}
              />
            </View>
          );
        case 'read-status':
          if (item.segment === 'queue') {
            return (
              <ResourceReadStatus
                observation={state.queueObservation}
                label="dispatch queue"
                collapseWhenIdle
              />
            );
          }
          if (item.segment === 'graph') {
            return (
              <ResourceReadStatus
                observation={state.graphsObservation}
                label="work graphs"
                collapseWhenIdle
              />
            );
          }
          return (
            <ResourceReadStatus
              observation={state.roadmapObservation}
              label="roadmap ideas"
              collapseWhenIdle
            />
          );
        case 'section-header':
          return (
            <View style={[styles.rowBetween, styles.sectionHeaderRow]}>
              <Text style={item.tone === 'warn' ? styles.warnSectionTitle : styles.sectionTitle}>
                {item.title}
              </Text>
              {item.showCreateBacklog ? (
                <Pressable
                  style={styles.createBtn}
                  disabled={!state.connected}
                  onPress={actions.openCreateBacklog}
                >
                  <Ionicons name="add" size={16} color={colors.bgBase} />
                  <Text style={styles.primaryBtnText}>New</Text>
                </Pressable>
              ) : null}
            </View>
          );
        case 'restore-item':
          return (
            <RestoreQueueCard
              item={item.item}
              busy={state.busyKey === `queue:${item.item.id}`}
              onOpenRun={actions.openRun}
              onCancel={handleCancelQueueItem}
            />
          );
        case 'queue-item':
          return (
            <QueuedDispatchCard
              item={item.item}
              busy={state.busyKey === `queue:${item.item.id}`}
              onOpenGraph={openGraphSegment}
              onCancel={handleCancelQueueItem}
            />
          );
        case 'parked-run':
          return (
            <ParkedRunCard
              run={item.run}
              busy={state.busyKey === `restore:${item.run.runId}`}
              onRestore={handleRestoreParkedRun}
              onOpenRun={actions.openRun}
            />
          );
        case 'backlog-item':
          return (
            <BacklogCard
              item={item.item}
              busy={state.busyKey === `backlog:${item.item.id}`}
              onOpen={actions.openBacklogItem}
              onMarkReady={handleMarkBacklogReady}
              onEnqueue={handleEnqueueBacklogItem}
              onOpenGraph={openGraphSegment}
              onOpenRun={actions.openRun}
            />
          );
        case 'work-graph':
          return (
            <WorkGraphCard
              projection={item.projection}
              expanded={state.selectedGraphId === item.projection.graph.id}
              onSelect={actions.selectGraph}
            />
          );
        case 'roadmap-item':
          return <RoadmapCard item={item.item} onOpen={actions.openRoadmapItem} />;
        case 'loading':
          return (
            <View style={styles.loadingRow}>
              <ActivityIndicator color={colors.accent} />
            </View>
          );
        case 'empty':
          return <Text style={styles.empty}>{item.message}</Text>;
      }
    },
    [
      actions.openBacklogItem,
      actions.openCreateBacklog,
      actions.openRoadmapItem,
      actions.openRun,
      actions.selectGraph,
      handleCancelQueueItem,
      handleEnqueueBacklogItem,
      handleMarkBacklogReady,
      handleRestoreParkedRun,
      handleSelectSegment,
      openGraphSegment,
      state.busyKey,
      state.connected,
      state.graphsObservation,
      state.queueObservation,
      state.roadmapObservation,
      state.segment,
      state.selectedGraphId,
    ],
  );

  const listExtraData = `${state.segment}:${state.busyKey ?? ''}:${state.selectedGraphId ?? ''}:${
    state.connected ? '1' : '0'
  }`;

  return (
    <View testID="companion-screen-plan" collapsable={false} style={styles.container}>
      <CollapsibleHeaderBar
        title="Plan"
        scrollY={scrollY}
        onPressTitle={scrollToTop}
        rightSlot={
          <View style={styles.headerRight}>
            <View style={styles.afkRow}>
              <Text style={styles.afkLabel}>AFK</Text>
              <Switch
                testID="companion-plan-afk-switch"
                value={state.afkMode}
                onValueChange={actions.toggleAfkMode}
                trackColor={{ false: colors.bgCardHover, true: colors.accent }}
                thumbColor={colors.textPrimary}
              />
            </View>
            <HeaderFilterButton compact />
          </View>
        }
      />
      <AnimatedPlanList
        ref={listRef}
        data={listItems}
        extraData={listExtraData}
        getItemType={(item) => item.kind}
        keyExtractor={planListItemKey}
        renderItem={renderItem}
        stickyHeaderIndices={STICKY_SEGMENT_INDICES}
        onScroll={scrollHandler}
        onContentSizeChange={onContentSizeChange}
        onLayout={onLayout}
        scrollEventThrottle={16}
        ListHeaderComponent={listHeader}
        contentContainerStyle={[styles.content, { paddingBottom: state.bottomPadding }]}
        ListFooterComponent={
          <View
            testID="companion-screen-plan-end"
            accessible
            collapsable={false}
            accessibilityLabel="End of Plan"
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
    </View>
  );
}

function MetricChip({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone: 'ok' | 'warn' | 'accent' | 'muted';
}) {
  const color =
    tone === 'ok'
      ? colors.statusOk
      : tone === 'warn'
        ? colors.statusWarn
        : tone === 'accent'
          ? colors.accent
          : colors.textPrimary;
  return (
    <View style={styles.metricChip}>
      <Text style={styles.metricLabel}>{label}</Text>
      <Text style={[styles.metricValue, { color }]}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  captureEndMarker: { height: 1 },
  container: { backgroundColor: colors.bgBase, flex: 1 },
  content: { paddingHorizontal: spacing.lg },
  headerContent: { gap: spacing.md, paddingBottom: spacing.sm, paddingTop: spacing.xs },
  headerRight: { alignItems: 'center', flexDirection: 'row', gap: spacing.sm },
  stripCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm,
    padding: spacing.lg,
  },
  afkRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.xs },
  afkLabel: { color: colors.textSecondary, fontSize: fonts.sizeXs, fontWeight: '700' },
  afkHint: { color: colors.accent, fontSize: fonts.sizeXs, fontFamily: fonts.mono },
  constrainedHint: { color: colors.textMuted, fontSize: fonts.sizeXs },
  metricRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  metricChip: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  metricLabel: { color: colors.textMuted, fontSize: 10, textTransform: 'uppercase' },
  metricValue: {
    ...tabularNums,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  slotPillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  slotPill: {
    alignItems: 'center',
    backgroundColor: colors.bgSurface,
    borderColor: colors.statusOk + '99',
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs + 2,
    maxWidth: '100%',
    paddingHorizontal: spacing.md,
    paddingVertical: 5,
  },
  slotPillName: {
    color: colors.statusOk,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  slotPillTitle: { color: colors.textSecondary, fontSize: fonts.sizeXs, maxWidth: 160 },
  digestCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.accent + '88',
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm,
    padding: spacing.lg,
  },
  digestHeader: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  decisionRow: {
    alignItems: 'center',
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    padding: spacing.sm,
  },
  flexOne: { flex: 1 },
  segmentStickyContainer: {
    backgroundColor: colors.bgBase,
    paddingVertical: spacing.sm,
  },
  sectionHeaderRow: {
    marginBottom: spacing.sm,
    marginTop: spacing.md,
  },
  sectionTitle: {
    ...tabularNums,
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '800',
  },
  warnSectionTitle: {
    ...tabularNums,
    color: colors.statusWarn,
    fontSize: fonts.sizeMd,
    fontWeight: '800',
  },
  card: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.xs,
    marginBottom: spacing.md,
    padding: spacing.md,
  },
  restoreCard: { borderColor: colors.statusWarn },
  rowBetween: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  cardHeading: {
    color: colors.textPrimary,
    flexShrink: 1,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
  },
  meta: { ...tabularNums, color: colors.textMuted, fontSize: fonts.sizeXs },
  badge: {
    color: colors.textSecondary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  accentBadge: {
    color: colors.accent,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  warnBadge: {
    color: colors.statusWarn,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  actionRow: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  primaryBtn: {
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  createBtn: {
    alignItems: 'center',
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    flexDirection: 'row',
    gap: 4,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  primaryBtnText: { color: colors.bgBase, fontSize: fonts.sizeXs, fontWeight: '900' },
  secondaryBtn: {
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  secondaryBtnText: { color: colors.accent, fontSize: fonts.sizeXs, fontWeight: '800' },
  linkText: { color: colors.accent, fontSize: fonts.sizeXs, fontWeight: '700' },
  notice: { color: colors.statusOk, fontSize: fonts.sizeXs },
  error: { color: colors.statusFail, fontSize: fonts.sizeXs },
  loadingRow: { paddingVertical: spacing.md },
  empty: { color: colors.textMuted, fontSize: fonts.sizeSm, paddingVertical: spacing.md },
  graphNodes: {
    borderTopColor: colors.bgCardHover,
    borderTopWidth: 1,
    gap: spacing.xs,
    marginTop: spacing.xs,
    paddingTop: spacing.xs,
  },
  nodeRow: { gap: 2, paddingVertical: 2 },
});
