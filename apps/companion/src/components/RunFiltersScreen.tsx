import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useShallow } from 'zustand/react/shallow';

import type { RunListViewSort } from '@farmslot/protocol';
import { FLOW_COLORS, FLOW_LABELS } from '@farmslot/theme';

import { colors, fonts, radii, spacing } from '../lib/theme';
import {
  FLOW_FILTERS,
  type FlowFilter,
  type LaneFilter,
  type StatusFilter,
  useRunFilterStore,
} from '../store/run-filters';

import { FormSheetHeader } from './FormSheetHeader';

const FLOW_OPTIONS: { label: string; value: FlowFilter; color: string }[] = FLOW_FILTERS.map(
  (flow) =>
    flow
      ? {
          label: FLOW_LABELS[flow] ?? flow,
          value: flow,
          color: FLOW_COLORS[flow] ?? colors.textMuted,
        }
      : { label: 'All', value: flow, color: colors.textMuted },
);

const LANE_OPTIONS: { label: string; value: LaneFilter; color: string }[] = [
  { label: 'All', value: '', color: colors.textMuted },
  { label: 'Hide evals', value: 'product', color: colors.accent },
  { label: 'Production', value: 'production', color: colors.statusOk },
  { label: 'Validation', value: 'validation', color: '#06b6d4' },
  { label: 'Comparison (evals)', value: 'comparison', color: '#f59e0b' },
];

const SORT_OPTIONS: { label: string; value: RunListViewSort }[] = [
  { label: 'Newest', value: 'newest' },
  { label: 'Oldest', value: 'oldest' },
  { label: 'Duration', value: 'duration' },
];

/** The usual orders, and the one a shared link chose if it is another. */
function sortOptions(sort: RunListViewSort): { label: string; value: RunListViewSort }[] {
  if (SORT_OPTIONS.some(({ value }) => value === sort)) return SORT_OPTIONS;
  const label = sort.replace('-', ' ');
  return [...SORT_OPTIONS, { label: `By ${label}`, value: sort }];
}

const STATUS_OPTIONS: { label: string; value: StatusFilter; color: string }[] = [
  { label: 'All', value: '', color: colors.textMuted },
  { label: 'Done', value: 'done', color: colors.statusOk },
  { label: 'Failed', value: 'failed', color: colors.statusFail },
  { label: 'Cancelled', value: 'cancelled', color: colors.textMuted },
];

function ChipRow<T extends string>({
  options,
  selected,
  onSelect,
}: {
  options: { label: string; value: T; color?: string }[];
  selected: T;
  onSelect: (value: T) => void;
}) {
  return (
    <View style={styles.chipRow}>
      {options.map((opt) => {
        const active = selected === opt.value;
        const accentColor = opt.color ?? colors.textMuted;
        return (
          <Pressable
            key={opt.value}
            style={[
              styles.chip,
              active
                ? { backgroundColor: accentColor + '30', borderColor: accentColor }
                : { backgroundColor: colors.bgInput, borderColor: colors.bgCardHover },
            ]}
            onPress={() => onSelect(opt.value)}
          >
            <Text style={[styles.chipText, { color: active ? accentColor : colors.textSecondary }]}>
              {opt.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function RunFiltersScreen() {
  const insets = useSafeAreaInsets();
  const {
    filters,
    setFlow,
    setLane,
    setSort,
    setSearch,
    setTag,
    setStatus,
    clearFamily,
    clearAll,
    activeCount,
  } = useRunFilterStore(
    useShallow((s) => ({
      filters: s.filters,
      setFlow: s.setFlow,
      setLane: s.setLane,
      setSort: s.setSort,
      setSearch: s.setSearch,
      setTag: s.setTag,
      setStatus: s.setStatus,
      clearFamily: s.clearFamily,
      clearAll: s.clearAll,
      activeCount: s.activeCount,
    })),
  );
  const count = activeCount();

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={[styles.content, { paddingBottom: spacing.xl + insets.bottom }]}
      keyboardShouldPersistTaps="handled"
    >
      <FormSheetHeader title="Run filters" />
      <View style={styles.introRow}>
        <Text style={styles.subtitle}>
          Search, refine, and sort the globally filtered run list.
        </Text>
        {count > 0 ? (
          <Pressable style={styles.clearBtn} onPress={clearAll}>
            <Text style={styles.clearText}>Clear</Text>
          </Pressable>
        ) : null}
      </View>
      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Search</Text>
        <TextInput
          style={styles.searchInput}
          value={filters.search}
          onChangeText={setSearch}
          placeholder="Ticket, PR, summary, or tag..."
          placeholderTextColor={colors.textMuted}
          autoCapitalize="none"
          autoCorrect={false}
        />
      </View>

      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Tag</Text>
        <TextInput
          style={styles.searchInput}
          value={filters.tag}
          onChangeText={setTag}
          placeholder="demo, launch, regression..."
          placeholderTextColor={colors.textMuted}
          autoCapitalize="none"
          autoCorrect={false}
        />
      </View>

      {filters.family ? (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Family</Text>
          <ChipRow
            options={[
              { label: 'All', value: '' },
              { label: filters.family, value: filters.family, color: colors.accent },
            ]}
            selected={filters.family}
            onSelect={(family) => {
              if (!family) clearFamily();
            }}
          />
        </View>
      ) : null}

      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Outcome (not used in Active)</Text>
        <ChipRow options={STATUS_OPTIONS} selected={filters.status} onSelect={setStatus} />
      </View>

      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Flow type</Text>
        <ChipRow options={FLOW_OPTIONS} selected={filters.flow} onSelect={setFlow} />
      </View>

      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Lane</Text>
        <ChipRow options={LANE_OPTIONS} selected={filters.lane} onSelect={setLane} />
      </View>

      <View style={styles.section}>
        <Text style={styles.sectionTitle}>Sort</Text>
        <ChipRow
          options={sortOptions(filters.sort).map((o) => ({ ...o, color: colors.accent }))}
          selected={filters.sort}
          onSelect={setSort}
        />
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { backgroundColor: colors.bgBase, flex: 1 },
  introRow: { alignItems: 'center', flexDirection: 'row', gap: spacing.md },
  subtitle: {
    color: colors.textMuted,
    flex: 1,
    fontSize: fonts.sizeXs,
    lineHeight: 17,
  },
  clearBtn: {
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
  },
  clearText: {
    color: colors.statusWarn,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  content: {
    gap: spacing.lg,
    padding: spacing.lg,
  },
  section: {
    gap: spacing.sm,
  },
  sectionTitle: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    textTransform: 'uppercase',
  },
  searchInput: {
    backgroundColor: colors.bgInput,
    borderColor: colors.bgCardHover,
    borderRadius: radii.md,
    borderWidth: 1,
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  chip: {
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  chipText: {
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
});
