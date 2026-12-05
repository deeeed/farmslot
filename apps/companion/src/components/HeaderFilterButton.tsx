import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { colors, fonts, spacing } from '../lib/theme';
import { useFilterStore } from '../store/filters';

import { resolveFilterPillLabel } from './collapsible-header-model';

interface HeaderFilterButtonProps {
  compact?: boolean;
}

export function HeaderFilterButton({ compact = false }: HeaderFilterButtonProps) {
  const router = useRouter();
  const filters = useFilterStore((s) => s.filters);
  const clearAll = useFilterStore((s) => s.clearAll);
  const availableProjects = useFilterStore((s) => s.availableProjects);
  const availableMachines = useFilterStore((s) => s.availableMachines);
  const initialized = useFilterStore((s) => s.initialized);
  const lastPersistenceError = useFilterStore((s) => s.lastPersistenceError);

  const filterCount = filters.projects.length + filters.machines.length;
  const hasFilters = filterCount > 0;
  const hasOptions = availableProjects.length > 0 || availableMachines.length > 0;

  if (!initialized && !hasFilters && !lastPersistenceError) return null;
  if (!hasFilters && !lastPersistenceError && !hasOptions) return null;

  if (!hasFilters) {
    return (
      <Pressable
        testID="companion-filter-edit"
        accessibilityRole="button"
        accessibilityLabel={
          lastPersistenceError ? `Edit filters (${lastPersistenceError})` : 'Edit filters'
        }
        hitSlop={8}
        style={[styles.iconPill, lastPersistenceError ? styles.iconPillWarn : null]}
        onPress={() => router.push('/filters')}
      >
        <Ionicons
          name="options-outline"
          size={16}
          color={lastPersistenceError ? colors.statusWarn : colors.textSecondary}
        />
      </Pressable>
    );
  }

  return (
    <View style={styles.activeGroup}>
      <Pressable
        testID="companion-filter-edit"
        accessibilityRole="button"
        accessibilityLabel={`Edit filters (${filterCount} active)`}
        hitSlop={6}
        style={styles.activeEditTarget}
        onPress={() => router.push('/filters')}
      >
        <Ionicons name="options-outline" size={14} color={colors.accent} />
        <Text style={styles.activeLabel} numberOfLines={1}>
          {resolveFilterPillLabel(filterCount, { compact })}
        </Text>
      </Pressable>
      <Pressable
        testID="companion-filter-clear"
        accessibilityRole="button"
        accessibilityLabel="Clear filters"
        hitSlop={6}
        style={styles.clearTarget}
        onPress={clearAll}
      >
        <Ionicons name="close" size={13} color={colors.accent} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  iconPill: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.bgCardHover,
    borderRadius: 999,
    borderWidth: 1,
    height: 30,
    justifyContent: 'center',
    width: 30,
  },
  iconPillWarn: {
    borderColor: colors.statusWarn,
  },
  activeGroup: {
    alignItems: 'center',
    backgroundColor: colors.accent + '1C',
    borderColor: colors.accent + '66',
    borderRadius: 999,
    borderWidth: 1,
    flexDirection: 'row',
    height: 30,
    overflow: 'hidden',
  },
  activeEditTarget: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs + 2,
    height: '100%',
    paddingLeft: spacing.md,
    paddingRight: spacing.sm,
  },
  activeLabel: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  clearTarget: {
    alignItems: 'center',
    borderLeftColor: colors.accent + '44',
    borderLeftWidth: StyleSheet.hairlineWidth,
    height: '100%',
    justifyContent: 'center',
    paddingHorizontal: spacing.sm + 2,
  },
});
