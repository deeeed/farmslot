import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';

import { OVERNIGHT_MODE_DEFAULTS, type ParkedRunSummary } from '@farmslot/protocol';

import { ResourceReadStatus } from '../../components/ResourceReadStatus';
import { useShownMarker } from '../../hooks/useShownMarker';
import { colors, floatingCopilotGutter, fonts, radii, spacing } from '../../lib/theme';

import {
  companionParkedCategoryLabel,
  companionRestoreTriggerLabel,
  formatCompanionSpend,
  PLAN_SEGMENTS,
} from './plan-model';
import type { usePlanController } from './use-plan-controller';

export default function PlanScreen({ screen }: { screen: ReturnType<typeof usePlanController> }) {
  useShownMarker('companion-screen-plan');
  const { state, actions } = screen;
  const { summary, digest } = state;

  return (
    <ScrollView
      testID="companion-screen-plan"
      style={styles.container}
      contentContainerStyle={[styles.content, { paddingBottom: state.bottomPadding }]}
    >
      {/* Slot Multiplexer Strip */}
      <View style={styles.stripCard} testID="companion-plan-multiplexer-strip">
        <View style={styles.stripHeader}>
          <Text style={styles.screenTitle}>Plan</Text>
          <View style={styles.overnightRow}>
            <Text style={styles.overnightLabel}>Overnight</Text>
            <Switch
              testID="companion-plan-overnight-switch"
              value={state.overnightMode}
              onValueChange={actions.toggleOvernightMode}
              trackColor={{ false: colors.bgCardHover, true: colors.accent }}
              thumbColor={colors.textPrimary}
            />
          </View>
        </View>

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
          <MetricChip label="Parked 0-slot" value={String(summary.parkedRuns.total)} tone="muted" />
        </View>

        {state.overnightMode ? (
          <Text style={styles.overnightHint} testID="companion-plan-overnight-hint">
            Auto-park {OVERNIGHT_MODE_DEFAULTS.waitPolicy} · onFailure:{' '}
            {OVERNIGHT_MODE_DEFAULTS.onFailure} · off-slot reviews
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
              <Pressable
                key={slot.slotId}
                style={styles.slotPill}
                onPress={() => actions.openSlot(slot.slotId)}
              >
                <Text style={styles.slotPillName}>{slot.slotId}</Text>
                <Text style={styles.slotPillTitle} numberOfLines={1}>
                  {slot.title}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}
      </View>

      {/* Overnight Digest */}
      {digest.hasActivity && !state.digestDismissed ? (
        <View style={styles.digestCard} testID="companion-plan-overnight-digest">
          <View style={styles.digestHeader}>
            <Text style={styles.sectionTitle}>Overnight Digest ({digest.windowHours}h)</Text>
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

      {/* 3-Way Segmented Control */}
      <View style={styles.segmentRow}>
        {PLAN_SEGMENTS.map((seg) => {
          const active = state.segment === seg.id;
          return (
            <Pressable
              key={seg.id}
              testID={`companion-plan-segment-${seg.id}`}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              style={[styles.segmentBtn, active ? styles.segmentBtnActive : null]}
              onPress={() => actions.setSegment(seg.id)}
            >
              <Text style={[styles.segmentText, active ? styles.segmentTextActive : null]}>
                {seg.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {state.notice ? <Text style={styles.notice}>{state.notice}</Text> : null}
      {state.error ? <Text style={styles.error}>{state.error}</Text> : null}

      {/* Segment Content */}
      {state.segment === 'queue' ? (
        <View style={styles.stack}>
          <ResourceReadStatus observation={state.queueObservation} label="dispatch queue" />

          {summary.restorePending.length > 0 ? (
            <View style={styles.stack}>
              <Text style={styles.warnSectionTitle}>
                Restore Pending ({summary.restorePending.length})
              </Text>
              {summary.restorePending.map((item) => (
                <View key={item.id} style={[styles.card, styles.restoreCard]}>
                  <View style={styles.rowBetween}>
                    <Text style={styles.cardHeading} numberOfLines={1}>
                      {item.label || item.ticketOrPr}
                    </Text>
                    <Text style={styles.warnBadge}>
                      {companionRestoreTriggerLabel(item.restoreTrigger)}
                    </Text>
                  </View>
                  <Text style={styles.meta}>
                    {item.project} · {item.restoreRunId ?? item.ticketOrPr} · Priority{' '}
                    {item.priority}
                  </Text>
                  <View style={styles.actionRow}>
                    {item.restoreRunId ? (
                      <Pressable
                        style={styles.secondaryBtn}
                        onPress={() => actions.openRun(item.restoreRunId!)}
                      >
                        <Text style={styles.secondaryBtnText}>Open</Text>
                      </Pressable>
                    ) : null}
                    <Pressable
                      style={styles.secondaryBtn}
                      disabled={state.busyKey === `queue:${item.id}`}
                      onPress={() => void actions.cancelQueueItem(item)}
                    >
                      <Text style={styles.secondaryBtnText}>Cancel</Text>
                    </Pressable>
                  </View>
                </View>
              ))}
            </View>
          ) : null}

          {summary.queuedDispatches.length > 0 ? (
            <View style={styles.stack}>
              <Text style={styles.sectionTitle}>
                Queued Dispatches ({summary.queuedDispatches.length})
              </Text>
              {summary.queuedDispatches.map((item) => (
                <View key={item.id} style={styles.card}>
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
                      <Pressable
                        style={styles.secondaryBtn}
                        onPress={() => actions.setSegment('graph')}
                      >
                        <Text style={styles.secondaryBtnText}>Graph</Text>
                      </Pressable>
                    ) : null}
                    <Pressable
                      style={styles.secondaryBtn}
                      disabled={state.busyKey === `queue:${item.id}`}
                      onPress={() => void actions.cancelQueueItem(item)}
                    >
                      <Text style={styles.secondaryBtnText}>Cancel</Text>
                    </Pressable>
                  </View>
                </View>
              ))}
            </View>
          ) : null}

          {summary.parkedRuns.total > 0 ? (
            <View style={styles.stack}>
              <Text style={styles.sectionTitle}>
                Parked Runs — 0 Slots ({summary.parkedRuns.total})
              </Text>
              {summary.parkedRuns.all.map((run: ParkedRunSummary) => (
                <View key={run.runId} style={styles.card}>
                  <View style={styles.rowBetween}>
                    <Text style={styles.cardHeading} numberOfLines={1}>
                      {run.title}
                    </Text>
                    <Text style={styles.accentBadge}>
                      {companionParkedCategoryLabel(run.category)}
                    </Text>
                  </View>
                  <Text style={styles.meta}>
                    {run.project}
                    {run.prNumber ? ` · PR #${run.prNumber}` : ''}
                    {run.restorePending ? ' · Restore queued' : ''}
                  </Text>
                  <View style={styles.actionRow}>
                    {!run.restorePending && run.machine ? (
                      <Pressable
                        style={styles.primaryBtn}
                        disabled={state.busyKey === `restore:${run.runId}`}
                        onPress={() => void actions.restoreParkedRun(run)}
                      >
                        <Text style={styles.primaryBtnText}>Restore</Text>
                      </Pressable>
                    ) : null}
                    <Pressable
                      style={styles.secondaryBtn}
                      onPress={() => actions.openRun(run.runId, run.status)}
                    >
                      <Text style={styles.secondaryBtnText}>Open</Text>
                    </Pressable>
                  </View>
                </View>
              ))}
            </View>
          ) : null}

          <View style={styles.rowBetween}>
            <Text style={styles.sectionTitle}>Backlog ({state.backlogItems.length})</Text>
            <Pressable
              style={styles.createBtn}
              disabled={!state.connected}
              onPress={actions.openCreateBacklog}
            >
              <Ionicons name="add" size={16} color={colors.bgBase} />
              <Text style={styles.primaryBtnText}>New</Text>
            </Pressable>
          </View>
          {state.backlogObservation.status === 'loading' ? (
            <ActivityIndicator color={colors.accent} />
          ) : state.backlogItems.length === 0 ? (
            <Text style={styles.empty}>No active backlog items in this scope.</Text>
          ) : (
            state.backlogItems.map((item) => (
              <Pressable
                key={item.id}
                style={styles.card}
                onPress={() => actions.openBacklogItem(item.id)}
              >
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
                      disabled={state.busyKey === `backlog:${item.id}`}
                      onPress={(e) => {
                        e.stopPropagation();
                        void actions.markBacklogReady(item);
                      }}
                    >
                      <Text style={styles.secondaryBtnText}>Mark ready</Text>
                    </Pressable>
                  ) : null}
                  {item.status === 'ready' && !item.workGraphId ? (
                    <Pressable
                      style={styles.primaryBtn}
                      disabled={state.busyKey === `backlog:${item.id}`}
                      onPress={(e) => {
                        e.stopPropagation();
                        void actions.enqueueBacklogItem(item);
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
                        actions.setSegment('graph');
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
                        actions.openRun(item.runId!, item.lastObservedRunStatus);
                      }}
                    >
                      <Text style={styles.secondaryBtnText}>Open run</Text>
                    </Pressable>
                  ) : null}
                </View>
              </Pressable>
            ))
          )}
        </View>
      ) : null}

      {state.segment === 'graph' ? (
        <View style={styles.stack}>
          <ResourceReadStatus observation={state.graphsObservation} label="work graphs" />
          {state.graphsObservation.status === 'loading' ? (
            <ActivityIndicator color={colors.accent} />
          ) : state.workGraphs.length === 0 ? (
            <Text style={styles.empty}>No work graphs in this scope.</Text>
          ) : (
            state.workGraphs.map((projection) => {
              const expanded = state.selectedGraphId === projection.graph.id;
              return (
                <View key={projection.graph.id} style={styles.card}>
                  <Pressable onPress={() => actions.selectGraph(projection.graph.id)}>
                    <View style={styles.rowBetween}>
                      <Text style={styles.cardHeading}>{projection.graph.title}</Text>
                      <Text style={styles.badge}>{projection.graph.status}</Text>
                    </View>
                    <Text style={styles.meta}>
                      {projection.graph.project} · {projection.nodes.length} nodes ·{' '}
                      {projection.edges.length} edges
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
            })
          )}
        </View>
      ) : null}

      {state.segment === 'ideas' ? (
        <View style={styles.stack}>
          <ResourceReadStatus observation={state.roadmapObservation} label="roadmap ideas" />
          {state.roadmapObservation.status === 'loading' ? (
            <ActivityIndicator color={colors.accent} />
          ) : state.roadmapItems.length === 0 ? (
            <Text style={styles.empty}>No roadmap ideas in this scope.</Text>
          ) : (
            state.roadmapItems.map((item) => (
              <Pressable
                key={item.id}
                style={styles.card}
                onPress={() => actions.openRoadmapItem(item.id)}
              >
                <View style={styles.rowBetween}>
                  <Text style={styles.accentBadge}>{item.stage}</Text>
                  <Text style={styles.meta}>{item.project}</Text>
                </View>
                <Text style={styles.cardHeading}>{item.title}</Text>
              </Pressable>
            ))
          )}
        </View>
      ) : null}
    </ScrollView>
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
  container: { backgroundColor: colors.bgBase, flex: 1 },
  content: { gap: spacing.lg, padding: spacing.lg },
  stripCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm,
    padding: spacing.lg,
  },
  stripHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingRight: floatingCopilotGutter,
  },
  screenTitle: { color: colors.textPrimary, fontSize: fonts.sizeXl, fontWeight: '900' },
  overnightRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.xs },
  overnightLabel: { color: colors.textSecondary, fontSize: fonts.sizeXs, fontWeight: '700' },
  overnightHint: { color: colors.accent, fontSize: fonts.sizeXs, fontFamily: fonts.mono },
  constrainedHint: { color: colors.textMuted, fontSize: fonts.sizeXs },
  metricRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  metricChip: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  metricLabel: { color: colors.textMuted, fontSize: 10, textTransform: 'uppercase' },
  metricValue: { fontFamily: fonts.mono, fontSize: fonts.sizeSm, fontWeight: '800' },
  slotPillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs },
  slotPill: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.statusOk,
    borderRadius: 999,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs,
    maxWidth: '100%',
    paddingHorizontal: spacing.md,
    paddingVertical: 4,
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
    borderColor: colors.accent,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.sm,
    padding: spacing.lg,
  },
  digestHeader: { alignItems: 'center', flexDirection: 'row', justifyContent: 'space-between' },
  decisionRow: {
    alignItems: 'center',
    backgroundColor: colors.bgSurface,
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    padding: spacing.sm,
  },
  flexOne: { flex: 1 },
  segmentRow: {
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    padding: 4,
  },
  segmentBtn: {
    alignItems: 'center',
    borderRadius: radii.sm,
    flex: 1,
    paddingVertical: spacing.sm,
  },
  segmentBtnActive: { backgroundColor: colors.accent },
  segmentText: { color: colors.textSecondary, fontSize: fonts.sizeSm, fontWeight: '800' },
  segmentTextActive: { color: colors.bgBase },
  stack: { gap: spacing.md },
  sectionTitle: { color: colors.textPrimary, fontSize: fonts.sizeMd, fontWeight: '800' },
  warnSectionTitle: { color: colors.statusWarn, fontSize: fonts.sizeMd, fontWeight: '800' },
  card: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.bgCardHover,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.xs,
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
  meta: { color: colors.textMuted, fontSize: fonts.sizeXs },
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
