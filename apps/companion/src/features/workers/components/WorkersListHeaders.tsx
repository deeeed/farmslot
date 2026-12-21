import { Ionicons } from '@expo/vector-icons';
import React, { useCallback } from 'react';
import { Pressable, Text, View } from 'react-native';

import type { TmuxWorkerNodeResult } from '@farmslot/protocol';

import { colors } from '../../../lib/theme';
import { tmuxWorkerNodeSummaryLabel } from '../../../lib/tmux-workers';
import { workersScreenStyles as styles } from '../styles/workers-screen.styles';
import {
  formatActiveTotalCount,
  formatIdleShellsPillLabel,
  formatTreeChildrenSummary,
} from '../workers-list-model';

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
  activeCount,
  attentionCount,
  collapsed,
  onToggle,
}: {
  groupKey: string;
  label: string;
  count: number;
  activeCount: number;
  attentionCount: number;
  collapsed: boolean;
  onToggle: (groupKey: string) => void;
}) {
  const handlePress = useCallback(() => {
    onToggle(groupKey);
  }, [groupKey, onToggle]);

  return (
    <Pressable
      testID={`companion-sessions-group-${groupKey}`}
      accessibilityRole="button"
      accessibilityState={{ expanded: !collapsed }}
      accessibilityLabel={`${label}, ${activeCount} active of ${count}${attentionCount ? `, ${attentionCount} need you` : ''}`}
      style={[styles.groupHeaderRow, collapsed && styles.groupHeaderRowCollapsed]}
      onPress={handlePress}
    >
      <View style={styles.groupHeaderLeft}>
        <Ionicons
          name={collapsed ? 'chevron-forward' : 'chevron-down'}
          size={14}
          color={colors.textSecondary}
        />
        <Text style={styles.headerTitle} numberOfLines={1}>
          {label}
        </Text>
      </View>
      <View style={styles.groupHeaderRight}>
        <Text
          testID={`companion-sessions-group-count-${groupKey}`}
          style={styles.groupCountText}
          numberOfLines={1}
        >
          {formatActiveTotalCount(activeCount, count)}
        </Text>
        {attentionCount > 0 ? (
          <View
            testID={`companion-sessions-group-attention-${groupKey}`}
            style={styles.waitingBadge}
          >
            <Text style={styles.waitingBadgeText}>{attentionCount} need you</Text>
          </View>
        ) : null}
      </View>
    </Pressable>
  );
});

/** Collapsible header bar for a Tree parent row with child sessions. */
export const TreeParentCollapseBar = React.memo(function TreeParentCollapseBar({
  recordKey,
  childCount,
  activeChildCount,
  attentionChildCount,
  collapsed,
  onToggle,
}: {
  recordKey: string;
  childCount: number;
  activeChildCount: number;
  attentionChildCount: number;
  collapsed: boolean;
  onToggle: (recordKey: string) => void;
}) {
  const handlePress = useCallback(() => {
    onToggle(recordKey);
  }, [onToggle, recordKey]);

  return (
    <Pressable
      testID={`sessions-tree-toggle-${recordKey}`}
      accessibilityRole="button"
      accessibilityState={{ expanded: !collapsed }}
      accessibilityLabel={`${collapsed ? 'Expand' : 'Collapse'} ${childCount} child ${childCount === 1 ? 'session' : 'sessions'}, ${activeChildCount} active${attentionChildCount ? `, ${attentionChildCount} need you` : ''}`}
      style={styles.treeCollapseBar}
      onPress={handlePress}
      hitSlop={4}
    >
      <View style={styles.treeCollapseLeft}>
        <Ionicons
          name={collapsed ? 'chevron-forward' : 'chevron-down'}
          size={13}
          color={colors.accent}
        />
        <Text style={styles.treeCollapseText} numberOfLines={1}>
          {formatTreeChildrenSummary(activeChildCount, childCount, collapsed)}
        </Text>
      </View>
      {attentionChildCount > 0 ? (
        <View testID={`sessions-tree-attention-${recordKey}`} style={styles.waitingBadge}>
          <Text style={styles.waitingBadgeText}>{attentionChildCount} need you</Text>
        </View>
      ) : null}
    </Pressable>
  );
});

/** One-tap reveal/hide pill for idle shell panes in tmux views. */
export const IdleShellsToggleRow = React.memo(function IdleShellsToggleRow({
  hiddenCount,
  hiding,
  onToggle,
}: {
  hiddenCount: number;
  hiding: boolean;
  onToggle: () => void;
}) {
  const label = formatIdleShellsPillLabel(hiddenCount, hiding);
  return (
    <View style={styles.idleShellRow}>
      <Pressable
        testID="sessions-reveal-idle-shells"
        accessibilityRole="button"
        accessibilityState={{ selected: !hiding }}
        accessibilityLabel={label}
        style={[styles.idleShellPill, !hiding && styles.filterButtonActive]}
        onPress={onToggle}
      >
        <Ionicons
          name={hiding ? 'eye-outline' : 'eye-off-outline'}
          size={13}
          color={hiding ? colors.textSecondary : colors.accent}
        />
        <Text style={[styles.idleShellPillText, !hiding && styles.filterButtonTextActive]}>
          {label}
        </Text>
      </Pressable>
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
