import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { colors, fonts, radii, spacing } from '../../lib/theme';

import { DROP_KIND_FILTERS, type DropKindFilter } from './clipboard-model';

/** Drops search plus kind and lane filter pills. */
export function ClipFilterBlock({
  searchQuery,
  onChangeSearchQuery,
  kindFilter,
  onChangeKindFilter,
  sources,
  activeSourceFilter,
  onChangeSourceFilter,
}: {
  searchQuery: string;
  onChangeSearchQuery: (value: string) => void;
  kindFilter: DropKindFilter;
  onChangeKindFilter: (value: DropKindFilter) => void;
  sources: readonly string[];
  activeSourceFilter: string;
  onChangeSourceFilter: (value: string) => void;
}) {
  return (
    <View style={styles.filterBlock}>
      <View style={styles.searchRow}>
        <Ionicons name="search-outline" size={16} color={colors.textMuted} />
        <TextInput
          testID="clip-search-input"
          style={styles.searchInput}
          value={searchQuery}
          onChangeText={onChangeSearchQuery}
          placeholder="Search drops, labels, tags, lanes…"
          placeholderTextColor={colors.textMuted}
          autoCapitalize="none"
          autoCorrect={false}
        />
        {searchQuery ? (
          <Pressable
            testID="clip-search-clear"
            accessibilityRole="button"
            accessibilityLabel="Clear search"
            onPress={() => onChangeSearchQuery('')}
          >
            <Ionicons name="close-circle" size={16} color={colors.textMuted} />
          </Pressable>
        ) : null}
      </View>

      <View style={styles.pillRow}>
        {DROP_KIND_FILTERS.map((entry) => {
          const active = kindFilter === entry.id;
          return (
            <Pressable
              key={entry.id}
              testID={`clip-filter-kind-${entry.id}`}
              accessibilityRole="button"
              style={[styles.pill, active && styles.pillActive]}
              onPress={() => onChangeKindFilter(entry.id)}
            >
              <Text style={[styles.pillText, active && styles.pillTextActive]}>{entry.label}</Text>
            </Pressable>
          );
        })}
      </View>

      {sources.length > 0 ? (
        <View style={styles.pillRow}>
          <Pressable
            testID="clip-filter-source-all"
            accessibilityRole="button"
            style={[styles.sourcePill, !activeSourceFilter && styles.sourcePillActive]}
            onPress={() => onChangeSourceFilter('')}
          >
            <Text
              style={[styles.sourcePillText, !activeSourceFilter && styles.sourcePillTextActive]}
            >
              All lanes
            </Text>
          </Pressable>
          {sources.map((source) => {
            const active = activeSourceFilter === source;
            return (
              <Pressable
                key={source}
                testID={`clip-filter-source-${source}`}
                accessibilityRole="button"
                style={[styles.sourcePill, active && styles.sourcePillActive]}
                onPress={() => onChangeSourceFilter(active ? '' : source)}
              >
                <Text style={[styles.sourcePillText, active && styles.sourcePillTextActive]}>
                  {source}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  filterBlock: { gap: spacing.sm },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.bgCard,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  searchInput: {
    flex: 1,
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    paddingVertical: 2,
  },
  pillRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  pill: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderWidth: 1,
    borderColor: colors.bgSurface,
  },
  pillActive: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  pillText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  pillTextActive: {
    color: colors.bgBase,
  },
  sourcePill: {
    backgroundColor: colors.bgSurface,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    borderWidth: 1,
    borderColor: colors.bgCard,
  },
  sourcePillActive: {
    borderColor: colors.accent,
    backgroundColor: colors.accent + '22',
  },
  sourcePillText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
  },
  sourcePillTextActive: {
    color: colors.accentHover,
  },
});
