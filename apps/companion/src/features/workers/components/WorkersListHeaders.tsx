import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Pressable, Text, View } from 'react-native';

import type { TmuxWorkerNodeResult } from '@farmslot/protocol';

import { colors } from '../../../lib/theme';
import { tmuxWorkerNodeSummaryLabel } from '../../../lib/tmux-workers';
import { workersScreenStyles as styles } from '../styles/workers-screen.styles';

export const NativeSectionHeader = React.memo(function NativeSectionHeader({
  count,
  waitingCount = 0,
  closedNativeCount,
  showClosedNative,
  onToggleShowClosed,
  onNewNativeSession,
}: {
  count: number;
  waitingCount?: number;
  closedNativeCount: number;
  showClosedNative: boolean;
  onToggleShowClosed: () => void;
  onNewNativeSession: () => void;
}) {
  return (
    <View style={styles.watchHeader}>
      <View style={styles.nativeHeaderText}>
        <View style={styles.watchTitleRow}>
          <Ionicons name="chatbubble-outline" size={14} color={colors.statusOk} />
          <Text style={styles.watchTitle}>Chat</Text>
          {waitingCount > 0 ? (
            <View
              testID="sessions-native-waiting-badge"
              style={{
                backgroundColor: colors.statusWarn + '26',
                borderRadius: 999,
                paddingHorizontal: 7,
                paddingVertical: 2,
              }}
            >
              <Text style={{ color: colors.statusWarn, fontSize: 10, fontWeight: '800' }}>
                {waitingCount} waiting
              </Text>
            </View>
          ) : null}
        </View>
        <Text style={styles.watchHint}>
          {count === 0
            ? 'No active standalone Farmslot Chat conversations.'
            : 'Tap a conversation to continue.'}
        </Text>
      </View>
      <View style={styles.nativeHeaderActions}>
        {closedNativeCount > 0 ? (
          <Pressable
            testID="sessions-toggle-closed"
            style={[styles.refreshButton, showClosedNative && styles.filterButtonActive]}
            onPress={onToggleShowClosed}
          >
            <Text
              style={[styles.filterButtonText, showClosedNative && styles.filterButtonTextActive]}
            >
              {showClosedNative
                ? `Hide closed (${closedNativeCount})`
                : `Show closed (${closedNativeCount})`}
            </Text>
          </Pressable>
        ) : null}
        <Pressable
          testID="sessions-new-native"
          style={styles.refreshButton}
          onPress={onNewNativeSession}
        >
          <Text style={styles.refreshText}>+ New</Text>
        </Pressable>
      </View>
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
