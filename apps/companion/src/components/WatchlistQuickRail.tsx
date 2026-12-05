import { Ionicons } from '@expo/vector-icons';
import React, { memo } from 'react';
import {
  type GestureResponderEvent,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { triggerSelectionHaptic } from '../lib/haptics';
import { colors, fonts, radii, spacing } from '../lib/theme';
import type { ResolvedWatchlistItem, WatchlistDestinationHref } from '../store/watchlist-model';

import { LivePulseDot } from './ui/LivePulseDot';

function toneColor(entry: ResolvedWatchlistItem): string {
  switch (entry.statusTone) {
    case 'running':
      return colors.lifecycleWorking;
    case 'ok':
      return colors.statusOk;
    case 'warn':
      return colors.statusWarn;
    case 'fail':
      return colors.statusFail;
    default:
      return colors.textMuted;
  }
}

export interface WatchlistQuickRailProps {
  items: readonly ResolvedWatchlistItem[];
  storageError?: string | null;
  onPressItem: (href: WatchlistDestinationHref, entry: ResolvedWatchlistItem) => void;
  onRemoveItem: (id: string) => void;
}

/**
 * Compact horizontal rail of watched Runs and Native Sessions rendered at the top of
 * Review's list ONLY when >= 1 item is watched (or a storage error needs surfacing).
 * Tapping any pill jumps straight into talking to the agent/session.
 */
export const WatchlistQuickRail = memo(function WatchlistQuickRail({
  items,
  storageError = null,
  onPressItem,
  onRemoveItem,
}: WatchlistQuickRailProps) {
  if (items.length === 0 && !storageError) return null;

  return (
    <View style={styles.outer}>
      {storageError ? (
        <Text testID="companion-watchlist-storage-error" style={styles.errorText} numberOfLines={2}>
          {storageError}
        </Text>
      ) : null}
      {items.length > 0 ? (
        <View testID="companion-watchlist-rail" style={styles.container}>
          <View style={styles.labelWrap}>
            <Ionicons name="star" size={11} color={colors.statusWarn} />
            <Text style={styles.eyebrow}>Watching</Text>
          </View>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.scrollContent}
          >
            {items.map((entry) => {
              const dotColor = toneColor(entry);
              const isTerminalTalk =
                entry.talkHref.pathname === '/workspace/slot/[slotId]/slot' &&
                entry.talkHref.params.mode === 'terminal';
              const handleUnpin = (event?: GestureResponderEvent) => {
                event?.stopPropagation();
                triggerSelectionHaptic();
                onRemoveItem(entry.item.id);
              };
              return (
                <Pressable
                  key={entry.item.id}
                  testID={`companion-watchlist-pill-${entry.item.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={`Talk to ${entry.title}`}
                  style={[styles.pill, entry.live && styles.pillLive]}
                  onPress={() => {
                    triggerSelectionHaptic();
                    onPressItem(entry.talkHref, entry);
                  }}
                >
                  {entry.pulsing ? (
                    <LivePulseDot color={dotColor} active size={6} />
                  ) : (
                    <View style={[styles.staticDot, { backgroundColor: dotColor }]} />
                  )}
                  <Ionicons
                    name={isTerminalTalk ? 'terminal-outline' : 'chatbubble-ellipses-outline'}
                    size={11}
                    color={entry.live ? colors.accent : colors.textMuted}
                  />
                  <Text numberOfLines={1} style={styles.pillTitle}>
                    {entry.title}
                  </Text>
                  <Pressable
                    testID={`companion-watchlist-unpin-${entry.item.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={`Unpin ${entry.title}`}
                    hitSlop={6}
                    style={styles.unpinButton}
                    onPress={handleUnpin}
                  >
                    <Text style={styles.unpinText}>×</Text>
                  </Pressable>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  outer: {
    gap: spacing.xs,
  },
  errorText: {
    color: colors.statusWarn,
    fontSize: fonts.sizeXs,
    paddingHorizontal: spacing.md,
  },
  container: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs + 2,
  },
  labelWrap: {
    alignItems: 'center',
    flexDirection: 'row',
    flexShrink: 0,
    gap: 3,
  },
  eyebrow: {
    color: colors.statusWarn,
    fontSize: 10,
    fontWeight: '900',
    letterSpacing: 0.4,
    textTransform: 'uppercase',
  },
  scrollContent: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs + 2,
    paddingRight: spacing.xs,
  },
  pill: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 5,
    maxWidth: 196,
    paddingLeft: spacing.sm + 1,
    paddingRight: spacing.xs + 1,
    paddingVertical: 4,
  },
  pillLive: {
    borderColor: colors.accent + '66',
  },
  staticDot: {
    borderRadius: 3,
    flexShrink: 0,
    height: 6,
    width: 6,
  },
  pillTitle: {
    color: colors.textPrimary,
    flexShrink: 1,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  unpinButton: {
    alignItems: 'center',
    height: 18,
    justifyContent: 'center',
    width: 18,
  },
  unpinText: {
    color: colors.textMuted,
    fontSize: fonts.sizeSm,
    fontWeight: '800',
    lineHeight: 16,
  },
});
