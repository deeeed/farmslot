import React, { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import {
  type PRRecommendation,
  type PRStatus,
  shortFamilyId,
  sourceObservationAge,
} from '@farmslot/protocol';

import { baseStyles, colors, fonts, radii, spacing } from '../lib/theme';

export type PRCardAction =
  | 'github'
  | 'family'
  | 'latestRun'
  | 'slot'
  | 'artifacts'
  | 'compare'
  | 'recipe'
  | 'diff'
  | 'terminal'
  | 'dispatchComplete';

const RECOMMENDATION_LABELS: Record<PRRecommendation, string> = {
  WORKING: 'Working',
  NEEDS_ATTENTION: 'Needs attention',
  IN_REVIEW: 'In review',
  READY: 'Ready',
  WAITING_FOR_MERGE: 'Waiting for merge',
  MERGED: 'Merged',
  CLOSED_WITHOUT_MERGE: 'Closed',
};

function recommendationColor(rec: PRRecommendation): string {
  switch (rec) {
    case 'NEEDS_ATTENTION':
      return colors.statusFail;
    case 'READY':
    case 'MERGED':
      return colors.statusOk;
    case 'IN_REVIEW':
    case 'WAITING_FOR_MERGE':
      return colors.statusWarn;
    case 'WORKING':
      return colors.accent;
    case 'CLOSED_WITHOUT_MERGE':
      return colors.textMuted;
    default:
      return colors.textMuted;
  }
}

export function prNeedsAttention(pr: PRStatus): boolean {
  return (
    pr.recommendation === 'NEEDS_ATTENTION' ||
    pr.mergeConflict ||
    pr.anyFailed ||
    pr.actionableBotComments.length > 0
  );
}

function shortId(value: string): string {
  if (!value) return '-';
  if (value.length <= 10) return value;
  return `${value.slice(0, 8)}…`;
}

function primaryAttentionReason(pr: PRStatus): string | null {
  if (pr.mergeConflict) return 'Merge conflict requires operator attention.';
  if (pr.actionableBotComments.length > 0) {
    return `${pr.actionableBotComments.length} actionable bot comment${pr.actionableBotComments.length === 1 ? '' : 's'}.`;
  }
  if (pr.failedNames.length > 0) return `Failed: ${pr.failedNames.slice(0, 2).join(', ')}`;
  if (pr.allFailedNames?.length) return `Failed: ${pr.allFailedNames.slice(0, 2).join(', ')}`;
  if (pr.anyFailed) return 'One or more watched checks failed.';
  return null;
}

/** Isolated 15s relative-age label so clock ticks never re-render the PR list or its cards. */
export const PRFreshnessLabel = React.memo(function PRFreshnessLabel({
  observedAt,
  focused,
}: {
  observedAt: number | undefined;
  focused: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!focused) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [focused, observedAt]);
  return (
    <Text style={styles.scopeText}>
      Last GitHub observation: {sourceObservationAge(observedAt, now)}
    </Text>
  );
});

export const PRCard = React.memo(function PRCard({
  pr,
  dispatching,
  onAction,
}: {
  pr: PRStatus;
  dispatching: boolean;
  onAction: (action: PRCardAction, pr: PRStatus) => void;
}) {
  const { passed, failed, pending, total } = pr.checkSummary;
  const all = pr.allCheckSummary;
  const recColor = recommendationColor(pr.recommendation);
  const primaryIssue = primaryAttentionReason(pr);

  return (
    <View style={[styles.prCard, prNeedsAttention(pr) && styles.attentionCard]}>
      <View style={styles.topRow}>
        <Text style={styles.prNumber}>#{pr.pr}</Text>
        <View style={[styles.recommendationBadge, { backgroundColor: recColor + '22' }]}>
          <Text style={[styles.recommendationText, { color: recColor }]}>
            {RECOMMENDATION_LABELS[pr.recommendation]}
          </Text>
        </View>
        {pr.slot ? <Text style={styles.slotText}>{pr.slot}</Text> : null}
      </View>

      <Text style={styles.prTitle} numberOfLines={2}>
        {pr.title}
      </Text>
      {pr.summary ? (
        <Text style={baseStyles.textMuted} numberOfLines={2}>
          {pr.summary}
        </Text>
      ) : null}
      {primaryIssue ? <Text style={styles.issueText}>{primaryIssue}</Text> : null}

      <View style={styles.ciBar}>
        {passed > 0 ? (
          <View style={[styles.ciSegment, { flex: passed, backgroundColor: colors.statusOk }]} />
        ) : null}
        {failed > 0 ? (
          <View style={[styles.ciSegment, { flex: failed, backgroundColor: colors.statusFail }]} />
        ) : null}
        {pending > 0 ? (
          <View style={[styles.ciSegment, { flex: pending, backgroundColor: colors.statusWarn }]} />
        ) : null}
        {total === 0 ? (
          <View style={[styles.ciSegment, { flex: 1, backgroundColor: colors.textMuted }]} />
        ) : null}
      </View>

      <View style={styles.metaRow}>
        <Text style={baseStyles.textMuted}>
          CI {passed}/{total} pass · {failed} fail · {pending} pending
        </Text>
        <Text
          style={[
            baseStyles.textMuted,
            { color: pr.mergeConflict ? colors.statusFail : colors.statusOk },
          ]}
        >
          {pr.mergeConflict ? 'Conflicts' : pr.merged ? 'Merged' : pr.prState}
        </Text>
      </View>
      {all && all.total !== total ? (
        <Text style={baseStyles.textMuted} numberOfLines={1}>
          GitHub total: {all.passed} pass · {all.failed} fail · {all.pending} pending ·{' '}
          {all.skipped} skipped
        </Text>
      ) : null}
      {pr.ownedFamily ? (
        <Text style={baseStyles.textMuted} numberOfLines={1}>
          Family: {pr.workflowState ?? 'unknown'} · {pr.familyRunCount ?? 0} runs ·{' '}
          {pr.mergeState?.replace(/_/g, ' ') ?? 'merge unknown'}
        </Text>
      ) : null}

      <PRCardActionsBar pr={pr} dispatching={dispatching} onAction={onAction} />
    </View>
  );
});

function PRCardActionsBar({
  pr,
  dispatching,
  onAction,
}: {
  pr: PRStatus;
  dispatching: boolean;
  onAction: (action: PRCardAction, pr: PRStatus) => void;
}) {
  const hasFamily = Boolean(pr.familyId);
  const hasLatestRun = Boolean(pr.latestRunId);
  const hasDiffTarget = hasLatestRun || Boolean(pr.slot);
  const canComplete = pr.prState === 'OPEN' && pr.recommendation === 'NEEDS_ATTENTION';

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.actions}
    >
      {canComplete ? (
        <PRAction
          label={dispatching ? 'Starting…' : 'Complete'}
          value="pr-complete"
          primary
          disabled={dispatching}
          onPress={() => onAction('dispatchComplete', pr)}
        />
      ) : null}
      {hasFamily ? (
        <PRAction
          label="Family"
          value={shortFamilyId(pr.familyId)}
          onPress={() => onAction('family', pr)}
        />
      ) : null}
      {hasLatestRun ? (
        <PRAction
          label="Run detail"
          value={shortId(pr.latestRunId ?? '')}
          onPress={() => onAction('latestRun', pr)}
        />
      ) : null}
      {pr.slot ? (
        <PRAction label="Slot" value={pr.slot} onPress={() => onAction('slot', pr)} />
      ) : null}
      {hasLatestRun ? (
        <PRAction label="Evidence files" value="review" onPress={() => onAction('artifacts', pr)} />
      ) : null}
      {hasLatestRun ? (
        <PRAction label="Before→After" value="compare" onPress={() => onAction('compare', pr)} />
      ) : null}
      {hasLatestRun ? (
        <PRAction label="Recipe files" value="current" onPress={() => onAction('recipe', pr)} />
      ) : null}
      {hasDiffTarget ? (
        <PRAction
          label="Diff view"
          value={hasLatestRun ? (pr.slot ? 'run/workspace' : 'run') : 'workspace'}
          onPress={() => onAction('diff', pr)}
        />
      ) : null}
      {pr.slot ? (
        <PRAction label="Terminal" value="live" onPress={() => onAction('terminal', pr)} />
      ) : null}
      <PRAction label="GitHub" value="open" onPress={() => onAction('github', pr)} />
    </ScrollView>
  );
}

function PRAction({
  label,
  value,
  onPress,
  primary,
  disabled,
}: {
  label: string;
  value: string;
  onPress: () => void;
  primary?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      style={[
        styles.actionButton,
        primary && styles.primaryAction,
        disabled && styles.actionDisabled,
      ]}
      disabled={disabled}
      onPress={onPress}
    >
      <Text style={[styles.actionText, primary && styles.primaryActionText]}>{label}</Text>
      <Text style={styles.actionValue} numberOfLines={1}>
        {value}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  scopeText: { color: colors.textMuted, fontSize: fonts.sizeXs, lineHeight: 16 },
  prCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCard,
    borderRadius: radii.md,
    borderWidth: 1,
    gap: spacing.md,
    marginBottom: spacing.md,
    padding: spacing.lg,
  },
  attentionCard: { borderColor: colors.statusFail + '66' },
  topRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.md },
  prNumber: { color: colors.accent, fontSize: fonts.sizeMd, fontWeight: '900' },
  recommendationBadge: {
    borderRadius: 999,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  recommendationText: {
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    textTransform: 'uppercase',
  },
  slotText: { color: colors.textMuted, flex: 1, fontSize: fonts.sizeXs, textAlign: 'right' },
  prTitle: { color: colors.textPrimary, fontSize: fonts.sizeMd, fontWeight: '800' },
  issueText: { color: colors.statusWarn, fontSize: fonts.sizeSm, fontWeight: '700' },
  ciBar: {
    backgroundColor: colors.bgInput,
    borderRadius: 3,
    flexDirection: 'row',
    height: 6,
    overflow: 'hidden',
  },
  ciSegment: { height: '100%' },
  metaRow: { flexDirection: 'row', justifyContent: 'space-between', gap: spacing.md },
  actions: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.xs,
    paddingRight: spacing.md,
  },
  actionButton: {
    backgroundColor: colors.bgInput,
    borderColor: colors.bgInput,
    borderRadius: radii.md,
    borderWidth: 1,
    minWidth: 104,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  primaryAction: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent + '66',
  },
  actionDisabled: { opacity: 0.5 },
  actionText: { color: colors.textSecondary, fontSize: fonts.sizeXs, fontWeight: '900' },
  actionValue: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    marginTop: 2,
  },
  primaryActionText: { color: colors.accent },
});
