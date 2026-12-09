import { memo, useMemo } from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  formatSubagentActivitySummary,
  isSubagentActiveInSession,
  type NativeSessionAnalytics,
  type NativeSessionInfo,
  type NativeSessionSubagentMetric,
} from '@farmslot/protocol';

import { useSharedClock } from '../../../hooks/useSharedClock';
import { analyticsStyles } from '../styles/native-analytics.styles';

const MAX_VISIBLE_COMPANION_SUBAGENT_ROWS = 4;

interface NativeActiveSubagentsBadgeProps {
  analytics?: NativeSessionAnalytics | null;
  sessionState?: NativeSessionInfo['state'];
  onPress: () => void;
}

/** Compact live active-subagent pill rendered in the Companion conversation header. */
export const NativeActiveSubagentsBadge = memo(function NativeActiveSubagentsBadge({
  analytics,
  sessionState,
  onPress,
}: NativeActiveSubagentsBadgeProps) {
  const activeCount = useMemo(() => {
    const list = analytics?.subagents ?? [];
    const visibleActive = list.filter((child) =>
      isSubagentActiveInSession(child, sessionState),
    ).length;
    const isTerminal = sessionState === 'closed' || sessionState === 'failed';
    const hasEvicted =
      (analytics?.subagentCount ?? 0) > list.length ||
      (analytics?.activeSubagentCount ?? 0) > list.length;
    return hasEvicted && !isTerminal
      ? Math.max(analytics?.activeSubagentCount ?? 0, visibleActive)
      : visibleActive;
  }, [
    analytics?.activeSubagentCount,
    analytics?.subagentCount,
    analytics?.subagents,
    sessionState,
  ]);

  if (activeCount <= 0) return null;
  const label = activeCount === 1 ? '1 subagent' : `${activeCount} subagents`;

  return (
    <Pressable
      testID="companion-native-active-subagents-badge"
      accessibilityRole="button"
      accessibilityLabel={`${label} active. Tap to open session analytics.`}
      style={analyticsStyles.activeBadge}
      onPress={onPress}
    >
      <View style={analyticsStyles.activeDot} />
      <Text style={analyticsStyles.activeBadgeText}>{label}</Text>
    </Pressable>
  );
});

interface NativeActiveSubagentsStripProps {
  subagents?: readonly NativeSessionSubagentMetric[];
  activeSubagentCount?: number;
  sessionState?: NativeSessionInfo['state'];
  onPress: () => void;
  /** Optional clock override for deterministic tests. */
  nowMs?: number;
}

/**
 * Compact live subagent progress tray anchored right above the Companion composer.
 * Uses Companion's shared focus- & foreground-aware 1s clock ONLY while subagents are running.
 */
export const NativeActiveSubagentsStrip = memo(function NativeActiveSubagentsStrip({
  subagents,
  activeSubagentCount,
  sessionState,
  onPress,
  nowMs,
}: NativeActiveSubagentsStripProps) {
  const active = useMemo(
    () => (subagents ?? []).filter((child) => isSubagentActiveInSession(child, sessionState)),
    [subagents, sessionState],
  );
  const isTerminal = sessionState === 'closed' || sessionState === 'failed';
  const totalActive = Math.max(isTerminal ? 0 : (activeSubagentCount ?? 0), active.length);
  const tickedNow = useSharedClock(1_000, nowMs === undefined && totalActive > 0);
  if (totalActive === 0) return null;

  const effectiveNow = nowMs ?? tickedNow;
  const visible = active.slice(0, MAX_VISIBLE_COMPANION_SUBAGENT_ROWS);
  const overflowCount = Math.max(0, totalActive - visible.length);

  return (
    <Pressable
      testID="companion-native-active-subagents-strip"
      accessibilityRole="button"
      accessibilityLabel={`${totalActive} active ${totalActive === 1 ? 'subagent' : 'subagents'}. Tap for session analytics.`}
      style={analyticsStyles.activeStrip}
      onPress={onPress}
    >
      {visible.map((child) => {
        const summary = formatSubagentActivitySummary(child, effectiveNow);
        const rightText = [summary.activityLabel, summary.elapsedLabel].filter(Boolean).join(' · ');
        return (
          <View
            key={child.id}
            testID="companion-native-active-subagent-row"
            style={analyticsStyles.activeStripRow}
          >
            <View style={analyticsStyles.activeStripLeft}>
              <View style={analyticsStyles.activeDot} />
              <Text numberOfLines={1} style={analyticsStyles.activeStripLabel}>
                {summary.primaryLabel}
              </Text>
              {summary.modelLabel ? (
                <Text numberOfLines={1} style={analyticsStyles.activeStripModel}>
                  · {summary.modelLabel}
                </Text>
              ) : null}
            </View>
            <Text numberOfLines={1} style={analyticsStyles.activeStripRight}>
              {rightText}
            </Text>
          </View>
        );
      })}
      {overflowCount > 0 ? (
        <Text
          testID="companion-native-active-subagents-overflow"
          style={analyticsStyles.activeStripOverflow}
        >
          +{overflowCount} more running
        </Text>
      ) : null}
    </Pressable>
  );
});
