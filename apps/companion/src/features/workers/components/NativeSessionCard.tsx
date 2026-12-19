import { Ionicons } from '@expo/vector-icons';
import React, { useCallback } from 'react';
import { type GestureResponderEvent, Pressable, StyleSheet, Text, View } from 'react-native';

import {
  type NativeSessionInfo,
  type SessionRollup,
  sessionWorkLinkItems,
} from '@farmslot/protocol';

import { nativeSessionStateTone, nativeSessionTitle } from '../../../lib/sessions-screen';
import { colors, fonts, spacing } from '../../../lib/theme';
import { workerCardsStyles as styles } from '../styles/worker-cards.styles';

import { SessionStatusBadge } from './SessionStatusBadge';

export const NativeSessionCard = React.memo(function NativeSessionCard({
  session,
  cue,
  depth = 0,
  lanes,
  watched,
  onPress,
  onToggleWatch,
}: {
  session: NativeSessionInfo;
  cue?: string;
  depth?: number;
  lanes?: { count: number; rollup: SessionRollup };
  watched: boolean;
  onPress: (session: NativeSessionInfo) => void;
  onToggleWatch: (session: NativeSessionInfo, event?: GestureResponderEvent) => void;
}) {
  const stateTone = nativeSessionStateTone(session.state);
  const chips = sessionWorkLinkItems(session.workLinks).map((row) => row.label);
  const handlePress = useCallback(() => {
    onPress(session);
  }, [onPress, session]);
  const handleToggleWatch = useCallback(
    (event: GestureResponderEvent) => {
      onToggleWatch(session, event);
    },
    [onToggleWatch, session],
  );

  return (
    <Pressable
      testID={`sessions-native-${session.id}`}
      style={[
        styles.workerCard,
        stateTone === 'ok' && styles.workerCardActive,
        depth > 0 && { marginLeft: Math.min(depth, 4) * spacing.md },
      ]}
      onPress={handlePress}
    >
      <View style={styles.workerTopRow}>
        <Text style={styles.workerTitle} numberOfLines={1}>
          {session.name?.trim() || nativeSessionTitle(session)}
        </Text>
        <Pressable
          testID="companion-session-watch-toggle"
          accessibilityRole="button"
          accessibilityState={{ selected: watched }}
          accessibilityLabel={watched ? 'Unpin session from watchlist' : 'Pin session to watchlist'}
          style={[styles.watchButton, watched && styles.watchButtonActive]}
          onPress={handleToggleWatch}
          hitSlop={8}
        >
          <Text style={styles.watchButtonText}>{watched ? '★' : '☆'}</Text>
        </Pressable>
        <View style={styles.nativeBadge}>
          <Ionicons name="chatbubble-outline" size={9} color={colors.statusOk} />
          <Text style={styles.nativeBadgeText}>chat</Text>
        </View>
        <SessionStatusBadge label={session.state} tone={stateTone} />
      </View>
      <Text style={styles.workerRef} numberOfLines={1}>
        {session.executionNodeId} · {session.id}
      </Text>
      <Text style={styles.workerSubtitle} numberOfLines={2}>
        {session.cwd}
      </Text>
      {cue ? (
        <Text
          testID={`sessions-native-cue-${session.id}`}
          style={styles.workerSubtitle}
          numberOfLines={1}
        >
          {cue}
        </Text>
      ) : null}
      {lanes || chips.length ? (
        <View style={localStyles.linkChipRow}>
          {lanes ? (
            <Text
              testID={`sessions-native-lanes-${session.id}`}
              style={[
                localStyles.linkChip,
                lanes.rollup.attention > 0 && localStyles.linkChipAttention,
              ]}
            >
              {lanes.count} {lanes.count === 1 ? 'lane' : 'lanes'}
              {lanes.rollup.attention ? ` · ${lanes.rollup.attention} need input` : ''}
            </Text>
          ) : null}
          {chips.map((chip) => (
            <Text key={chip} style={localStyles.linkChip} numberOfLines={1}>
              {chip}
            </Text>
          ))}
        </View>
      ) : null}
    </Pressable>
  );
});

/** Repo or PR / Work bucket heading from the shared session tree, with its rollup. */
export const NativeGroupHeader = React.memo(function NativeGroupHeader({
  groupKey,
  label,
  rollup,
}: {
  groupKey: string;
  label: string;
  rollup: SessionRollup;
}) {
  return (
    <View testID={`companion-sessions-group-${groupKey}`} style={localStyles.groupHeader}>
      <Text style={localStyles.groupHeaderTitle} numberOfLines={1}>
        {label}
      </Text>
      <Text style={localStyles.groupCount}>
        {rollup.active}/{rollup.total} active
        {rollup.attention ? ` · ${rollup.attention} need input` : ''}
      </Text>
    </View>
  );
});

const localStyles = StyleSheet.create({
  linkChipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs, marginTop: spacing.xs },
  linkChip: {
    borderColor: colors.borderStrong,
    borderRadius: 999,
    borderWidth: 1,
    color: colors.textSecondary,
    fontFamily: fonts.mono,
    fontSize: 10,
    paddingHorizontal: 6,
  },
  linkChipAttention: { borderColor: colors.statusWarn, color: colors.statusWarn },
  groupHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingBottom: spacing.xs,
    paddingTop: spacing.sm,
  },
  groupHeaderTitle: { color: colors.textPrimary, flex: 1, fontSize: 13, fontWeight: '600' },
  groupCount: { color: colors.textMuted, fontFamily: fonts.mono, fontSize: 12 },
});
