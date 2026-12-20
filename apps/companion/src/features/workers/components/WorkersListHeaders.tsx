import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Pressable, Text, View } from 'react-native';

import type { TmuxWorkerNodeResult } from '@farmslot/protocol';

import { colors } from '../../../lib/theme';
import { tmuxWorkerNodeSummaryLabel } from '../../../lib/tmux-workers';
import { workersScreenStyles as styles } from '../styles/workers-screen.styles';

export const SessionsSectionHeader = React.memo(function SessionsSectionHeader({
  hint,
  waitingCount,
  showClosed,
  onToggleShowClosed,
  onNewChat,
}: {
  hint: string;
  waitingCount: number;
  /** Absent where closed rows are never hidden. */
  showClosed?: boolean;
  onToggleShowClosed: () => void;
  onNewChat: () => void;
}) {
  return (
    <View style={styles.watchHeader}>
      <View style={styles.nativeHeaderText}>
        <View style={styles.watchTitleRow}>
          <Ionicons name="chatbubble-outline" size={14} color={colors.statusOk} />
          <Text style={styles.watchTitle}>Sessions</Text>
          {waitingCount > 0 ? (
            <View testID="sessions-native-waiting-badge" style={styles.waitingBadge}>
              <Text style={styles.waitingBadgeText}>{waitingCount} need you</Text>
            </View>
          ) : null}
        </View>
        <Text style={styles.watchHint}>{hint}</Text>
      </View>
      <View style={styles.nativeHeaderActions}>
        {showClosed === undefined ? null : (
          <Pressable
            testID="sessions-toggle-closed"
            accessibilityRole="button"
            accessibilityState={{ selected: showClosed }}
            style={[styles.refreshButton, showClosed && styles.filterButtonActive]}
            onPress={onToggleShowClosed}
          >
            <Text style={[styles.filterButtonText, showClosed && styles.filterButtonTextActive]}>
              {showClosed ? 'Hide closed' : 'Show closed'}
            </Text>
          </Pressable>
        )}
        <Pressable testID="sessions-new-native" style={styles.refreshButton} onPress={onNewChat}>
          <Text style={styles.refreshText}>+ New</Text>
        </Pressable>
      </View>
    </View>
  );
});

/** Repo or PR / Work bucket heading from the shared workbench groups. */
export const SessionGroupHeader = React.memo(function SessionGroupHeader({
  groupKey,
  label,
  count,
  attentionCount,
}: {
  groupKey: string;
  label: string;
  count: number;
  attentionCount: number;
}) {
  return (
    <View testID={`companion-sessions-group-${groupKey}`} style={styles.headerRow}>
      <Text style={styles.headerTitle} numberOfLines={1}>
        {label}
      </Text>
      <Text style={styles.headerMeta} numberOfLines={1}>
        {count}
        {attentionCount ? ` · ${attentionCount} need you` : ''}
      </Text>
    </View>
  );
});

export const SessionsMoreRow = React.memo(function SessionsMoreRow({
  remaining,
  loading,
  error,
  onLoadMore,
}: {
  remaining: number;
  loading: boolean;
  error?: string;
  onLoadMore: () => void;
}) {
  return (
    <View>
      {error ? <Text style={styles.errorText}>{error}</Text> : null}
      <Pressable
        testID="sessions-load-more"
        accessibilityRole="button"
        style={[styles.refreshButton, styles.loadMoreButton]}
        disabled={loading}
        onPress={onLoadMore}
      >
        <Text style={styles.refreshText}>
          {loading ? 'Reading…' : error ? 'Try again' : `Load more (${remaining})`}
        </Text>
      </Pressable>
    </View>
  );
});

export const WatchlistSectionHeader = React.memo(function WatchlistSectionHeader({
  count,
}: {
  count: number;
}) {
  return (
    <View testID="sessions-watchlist-header" style={styles.watchHeader}>
      <View>
        <Text style={styles.watchTitle}>Watchlist</Text>
        <Text style={styles.watchHint}>
          Local only. Pin runs, Farmslot Chat sessions, or tmux panes for 1-tap access.
        </Text>
      </View>
      <Text style={styles.watchCount}>{count}</Text>
    </View>
  );
});

export const NodeHeaderRow = React.memo(function NodeHeaderRow({
  node,
}: {
  node: TmuxWorkerNodeResult;
}) {
  return (
    <View style={styles.headerRow}>
      <Text style={styles.headerTitle}>{node.nodeId}</Text>
      <Text style={[styles.headerMeta, !node.ok && styles.headerError]} numberOfLines={1}>
        {tmuxWorkerNodeSummaryLabel(node)}
      </Text>
    </View>
  );
});

export const WindowHeaderRow = React.memo(function WindowHeaderRow({
  window,
  windowName,
  paneCount,
}: {
  window: string;
  windowName?: string;
  paneCount: number;
}) {
  const nameSuffix = windowName ? ` · ${windowName}` : '';
  return (
    <View style={styles.windowRow}>
      <Text style={styles.windowLabel} numberOfLines={1}>
        window {window}
        {nameSuffix}
      </Text>
      <Text style={styles.windowMeta} numberOfLines={1}>
        {paneCount} pane{paneCount === 1 ? '' : 's'}
      </Text>
    </View>
  );
});
