import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Pressable, Text, View } from 'react-native';

import { colors } from '../../../lib/theme';
import { evalsFilterStyles as styles } from '../styles/evals-filters.styles';

/** Header badge: how many filters are on, back to the chips on tap, and a clear button. */
export function EvalsFilterBadge({
  count,
  onShow,
  onClear,
}: {
  count: number;
  onShow: () => void;
  onClear: () => void;
}) {
  return (
    <View style={[styles.badge, count > 0 && styles.badgeActive]}>
      <Pressable
        testID="evals-filter-badge"
        accessibilityRole="button"
        accessibilityLabel={count ? `Show Evals filters (${count} active)` : 'Show Evals filters'}
        hitSlop={8}
        style={styles.badgeTarget}
        onPress={onShow}
      >
        <Ionicons
          name="options-outline"
          size={15}
          color={count ? colors.accent : colors.textSecondary}
        />
        {count ? <Text style={styles.badgeText}>{count}</Text> : null}
      </Pressable>
      {count ? (
        <Pressable
          testID="evals-filter-badge-clear"
          accessibilityRole="button"
          accessibilityLabel="Clear Evals search and filters"
          hitSlop={8}
          style={styles.badgeTarget}
          onPress={onClear}
        >
          <Ionicons name="close" size={14} color={colors.accent} />
        </Pressable>
      ) : null}
    </View>
  );
}

/** `3 of 12 trials`, and the way back when nothing matches. Hidden while every row shows. */
export function EvalsMatchCount({
  shown,
  total,
  noun,
  filtered,
  onClear,
}: {
  shown: number;
  total: number;
  noun: string;
  filtered: boolean;
  onClear: () => void;
}) {
  if (!filtered || !total) return null;
  return (
    <View style={shown ? styles.count : styles.noMatch}>
      <Text testID="evals-match-count" style={styles.countText}>
        {shown ? `${shown} of ${total} ${noun}` : `No ${noun} match. ${total} hidden by filters.`}
      </Text>
      <Pressable
        testID="evals-clear-filters"
        accessibilityRole="button"
        accessibilityLabel="Clear search and filters"
        hitSlop={10}
        onPress={onClear}
      >
        <Text style={styles.clear}>Clear filters</Text>
      </Pressable>
    </View>
  );
}
