import { Ionicons } from '@expo/vector-icons';
import React, { useCallback } from 'react';
import { type GestureResponderEvent, Pressable, Text, View } from 'react-native';

import { LivePulseDot } from '../../../components/ui/LivePulseDot';
import { triggerSelectionHaptic } from '../../../lib/haptics';
import { colors } from '../../../lib/theme';
import type {
  ResolvedWatchlistItem,
  WatchlistDestinationHref,
} from '../../../store/watchlist-model';
import { workerCardsStyles as styles } from '../styles/worker-cards.styles';

import { SessionStatusBadge } from './SessionStatusBadge';

export const OrchestratorWatchCard = React.memo(function OrchestratorWatchCard({
  entry,
  onOpenHref,
  onRemove,
}: {
  entry: ResolvedWatchlistItem;
  onOpenHref: (href: WatchlistDestinationHref) => void;
  onRemove: (id: string, event?: GestureResponderEvent) => void;
}) {
  const { item } = entry;
  const isChat = item.kind === 'native';
  const handlePressCard = useCallback(() => {
    triggerSelectionHaptic();
    onOpenHref(entry.talkHref);
  }, [entry.talkHref, onOpenHref]);
  const handleRemove = useCallback(
    (event: GestureResponderEvent) => {
      onRemove(entry.item.id, event);
    },
    [entry.item.id, onRemove],
  );
  const handlePressTimeline = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation();
      triggerSelectionHaptic();
      if (entry.timelineHref) onOpenHref(entry.timelineHref);
    },
    [entry.timelineHref, onOpenHref],
  );

  return (
    <Pressable
      testID={`sessions-watch-${entry.item.id}`}
      style={[styles.watchCard, !entry.live && styles.watchCardStale]}
      disabled={entry.private}
      onPress={handlePressCard}
    >
      <View style={styles.workerTopRow}>
        {entry.pulsing ? <LivePulseDot color={colors.statusOk} active size={7} /> : null}
        <Text style={styles.workerTitle} numberOfLines={1}>
          {entry.title}
        </Text>
        <View style={isChat ? styles.nativeBadge : styles.pinnedBadge}>
          {isChat ? <Ionicons name="chatbubble-outline" size={9} color={colors.statusOk} /> : null}
          <Text style={isChat ? styles.nativeBadgeText : styles.pinnedBadgeText}>
            {isChat ? 'chat' : item.kind}
          </Text>
        </View>
        <SessionStatusBadge label={entry.statusLabel} tone={entry.statusTone} />
        <Pressable
          testID={`sessions-watch-unpin-${entry.item.id}`}
          accessibilityRole="button"
          accessibilityLabel={`Unpin ${entry.title}`}
          style={[styles.watchButton, styles.watchButtonActive]}
          onPress={handleRemove}
          hitSlop={8}
        >
          <Text style={styles.watchButtonText}>★</Text>
        </Pressable>
      </View>
      {entry.subtitle ? (
        <Text style={styles.workerRef} numberOfLines={1}>
          {entry.subtitle}
        </Text>
      ) : null}
      {item.kind === 'run' && entry.timelineHref && !entry.private ? (
        <View style={styles.watchActionRow}>
          <Text style={styles.watchTalkHint}>Tap to talk</Text>
          <Pressable
            testID={`sessions-watch-timeline-${item.runId}`}
            accessibilityRole="button"
            accessibilityLabel={`Open timeline for ${entry.title}`}
            style={styles.timelineChip}
            onPress={handlePressTimeline}
            hitSlop={6}
          >
            <Text style={styles.timelineChipText}>Timeline</Text>
          </Pressable>
        </View>
      ) : null}
    </Pressable>
  );
});
