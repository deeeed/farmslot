import React, { useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  type LivePlanTarget,
  type MultiGraphOverviewCard,
  planCountLabel,
  type WorkGraphDismissRun,
} from '@farmslot/protocol';

import { colors, fonts, radii, spacing, tabularNums } from '../../lib/theme';

import { type PlanGraphNodeView, planGraphNodeViews } from './plan-graph-node-model';
import { PlanGoalPanel } from './PlanGoalPanel';
import type { PlanGoalCommand } from './use-plan-goal-actions';
import type { PlanGraphDismiss } from './use-plan-graph-dismiss';
import { WorkGraphDismissControls } from './WorkGraphDismissControls';

function GraphNodeRow({
  view,
  selected,
  onOpenTarget,
}: {
  view: PlanGraphNodeView;
  selected: boolean;
  onOpenTarget: (target: LivePlanTarget) => void;
}) {
  const session = view.kind === 'session';
  return (
    <View
      accessibilityState={{ selected }}
      style={[styles.nodeRow, session && styles.sessionNodeRow, selected && styles.selectedNodeRow]}
      testID={`companion-plan-node-${view.id}`}
    >
      <View style={styles.rowBetween}>
        <Text style={styles.cardHeading} numberOfLines={1}>
          {session ? 'Session: ' : ''}
          {view.title}
        </Text>
        {view.links.length > 0 ? (
          <View style={styles.linkRow}>
            {view.links.map((link) => (
              <Pressable
                key={link.kind}
                testID={`companion-plan-node-${view.id}-${link.kind}`}
                accessibilityRole="link"
                accessibilityLabel={`Open ${link.label.toLowerCase()} for ${view.title}`}
                hitSlop={6}
                style={styles.linkBtn}
                onPress={() => onOpenTarget(link.target)}
              >
                <Text style={styles.linkText}>{link.label}</Text>
              </Pressable>
            ))}
          </View>
        ) : null}
      </View>
      <Text style={view.attention ? styles.warnMeta : styles.meta}>{view.meta}</Text>
      {view.blockedBy.length > 0 ? (
        <Text style={styles.meta}>Waits on {view.blockedBy.join(', ')}</Text>
      ) : null}
      {view.unblocks.length > 0 ? (
        <Text style={styles.meta}>Unblocks {view.unblocks.join(', ')}</Text>
      ) : null}
    </View>
  );
}

/** Plan graph card: node pills when collapsed; goal status and node rows when expanded. */
export const WorkGraphCard = React.memo(function WorkGraphCard({
  card,
  expanded,
  selectedNodeId,
  runs,
  goalBusy,
  dismissBusy,
  onSelect,
  onOpenTarget,
  onGoalCommand,
  onDismiss,
}: {
  card: MultiGraphOverviewCard;
  expanded: boolean;
  selectedNodeId: string | null;
  runs: readonly WorkGraphDismissRun[];
  goalBusy: boolean;
  dismissBusy: boolean;
  onSelect: (id: string) => void;
  onOpenTarget: (target: LivePlanTarget) => void;
  onGoalCommand: (command: PlanGoalCommand) => Promise<boolean>;
  onDismiss: PlanGraphDismiss;
}) {
  const projection = card.graph;
  const goalState = projection.graph.executionPolicy?.state;
  const nodeViews = useMemo(
    () =>
      expanded
        ? planGraphNodeViews(
            projection,
            new Map(card.nodePills.map((pill) => [pill.id, pill.title])),
          )
        : [],
    [card.nodePills, expanded, projection],
  );
  return (
    <View style={styles.card} testID={`companion-plan-graph-${projection.graph.id}`}>
      <Pressable onPress={() => onSelect(projection.graph.id)}>
        <View style={styles.rowBetween}>
          <Text style={styles.cardHeading}>{projection.graph.title}</Text>
          <Text style={styles.badge}>
            {goalState ? `goal:${goalState} · ` : ''}
            {projection.graph.status}
          </Text>
        </View>
        <Text style={styles.meta}>
          {projection.graph.project} · {planCountLabel(card.totalNodes, 'step')} ·{' '}
          {planCountLabel(card.edgeCount, 'link')}
        </Text>
        {card.nodePills.length > 0 ? (
          <View style={styles.nodePillRow}>
            {card.nodePills.map((pill) => (
              <View key={pill.id} style={styles.nodePill}>
                <Text style={styles.nodePillText} numberOfLines={1}>
                  {pill.title} · {pill.status}
                </Text>
              </View>
            ))}
            {card.hiddenNodeCount > 0 ? (
              <View style={styles.nodePill}>
                <Text style={styles.nodePillText}>+{card.hiddenNodeCount} more</Text>
              </View>
            ) : null}
          </View>
        ) : null}
      </Pressable>
      {expanded ? (
        <View
          style={styles.graphNodes}
          testID={`companion-plan-graph-nodes-${projection.graph.id}`}
        >
          <PlanGoalPanel projection={projection} busy={goalBusy} onGoalCommand={onGoalCommand} />
          {nodeViews.map((view) => (
            <GraphNodeRow
              key={view.id}
              view={view}
              selected={view.id === selectedNodeId}
              onOpenTarget={onOpenTarget}
            />
          ))}
        </View>
      ) : null}
      <WorkGraphDismissControls
        projection={projection}
        runs={runs}
        busy={dismissBusy}
        onDismiss={onDismiss}
      />
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.xs,
    marginBottom: spacing.md,
    padding: spacing.md,
  },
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
  warnMeta: { ...tabularNums, color: colors.statusWarn, fontSize: fonts.sizeXs },
  badge: {
    color: colors.textSecondary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  nodePillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs, marginTop: spacing.xs },
  nodePill: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    maxWidth: '100%',
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
  },
  nodePillText: {
    color: colors.textSecondary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
  },
  graphNodes: {
    borderTopColor: colors.bgCardHover,
    borderTopWidth: 1,
    gap: spacing.xs,
    marginTop: spacing.xs,
    paddingTop: spacing.xs,
  },
  nodeRow: { gap: 2, paddingVertical: 2 },
  selectedNodeRow: { backgroundColor: colors.bgCard, borderRadius: radii.md },
  sessionNodeRow: {
    borderLeftColor: colors.accent,
    borderLeftWidth: 2,
    paddingLeft: spacing.sm,
  },
  linkRow: { flexDirection: 'row', gap: spacing.xs },
  linkBtn: {
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  linkText: { color: colors.accent, fontSize: fonts.sizeXs, fontWeight: '800' },
});
