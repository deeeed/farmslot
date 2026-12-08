import { Ionicons } from '@expo/vector-icons';
import React, { useCallback } from 'react';
import { type GestureResponderEvent, Pressable, Text, View } from 'react-native';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { nativeSessionStateTone, nativeSessionTitle } from '../../../lib/sessions-screen';
import { colors } from '../../../lib/theme';
import { workerCardsStyles as styles } from '../styles/worker-cards.styles';

import { SessionStatusBadge } from './SessionStatusBadge';

export const NativeSessionCard = React.memo(function NativeSessionCard({
  session,
  watched,
  onPress,
  onToggleWatch,
}: {
  session: NativeSessionInfo;
  watched: boolean;
  onPress: (session: NativeSessionInfo) => void;
  onToggleWatch: (session: NativeSessionInfo, event?: GestureResponderEvent) => void;
}) {
  const stateTone = nativeSessionStateTone(session.state);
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
      style={[styles.workerCard, stateTone === 'ok' && styles.workerCardActive]}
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
    </Pressable>
  );
});
