import React from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { InlineSearchInput } from '../../components/InlineSearchInput';
import { LivePulseDot } from '../../components/ui/LivePulseDot';
import { ScalePressable } from '../../components/ui/ScalePressable';
import type { CollapsibleSearchBinding } from '../../components/use-collapsible-header-scroll';
import { colors, fonts, radii, spacing, tabularNums } from '../../lib/theme';
import { FleetHealthPill } from '../fleet-health/FleetHealthPill';

import type { FleetCountsSummary, FleetStatusFilter } from './fleet-filter-model';

const STATUS_CHIPS: ReadonlyArray<{ id: FleetStatusFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'busy', label: 'Busy' },
  { id: 'ready', label: 'Ready' },
  { id: 'issues', label: 'Issues' },
];

function chipCount(counts: FleetCountsSummary, id: FleetStatusFilter): number {
  switch (id) {
    case 'all':
      return counts.total;
    case 'busy':
      return counts.busy;
    case 'ready':
      return counts.ready;
    case 'issues':
      return counts.issues;
  }
}

export function FleetSummaryControls({
  counts,
  query,
  onChangeQuery,
  statusFilter,
  onChangeStatusFilter,
  search,
}: {
  search?: CollapsibleSearchBinding;
  counts: FleetCountsSummary;
  query: string;
  onChangeQuery: (value: string) => void;
  statusFilter: FleetStatusFilter;
  onChangeStatusFilter: (next: FleetStatusFilter) => void;
}) {
  return (
    <View style={styles.wrap}>
      <View style={styles.summaryRow} testID="companion-fleet-summary-strip">
        <LivePulseDot
          color={counts.busy > 0 ? colors.lifecycleWorking : colors.lifecycleReady}
          active={counts.busy > 0}
          size={6}
        />
        <Text style={styles.summaryText} numberOfLines={1}>
          {counts.busy} busy · {counts.ready} ready
          {counts.issues > 0
            ? ` · ${counts.issues} issue${counts.issues === 1 ? '' : 's'}`
            : ' · 0 issues'}
        </Text>
        <FleetHealthPill />
      </View>

      <InlineSearchInput
        testID="companion-fleet-search"
        value={query}
        onChangeText={onChangeQuery}
        placeholder="Search slots, machines, branches, runs…"
        search={search}
      />

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.chipRow}
      >
        {STATUS_CHIPS.map((chip) => {
          const active = statusFilter === chip.id;
          const count = chipCount(counts, chip.id);
          const isIssueTone = chip.id === 'issues' && count > 0;
          return (
            <ScalePressable
              key={chip.id}
              testID={`companion-fleet-filter-${chip.id}`}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              haptic="selection"
              scaleTo={0.95}
              style={[
                styles.chip,
                active && styles.chipActive,
                !active && isIssueTone && styles.chipIssue,
              ]}
              onPress={() => onChangeStatusFilter(chip.id)}
            >
              <Text
                style={[
                  styles.chipLabel,
                  active && styles.chipLabelActive,
                  !active && isIssueTone && styles.chipLabelIssue,
                ]}
              >
                {chip.label}
              </Text>
              <Text
                style={[
                  styles.chipCount,
                  active && styles.chipCountActive,
                  !active && isIssueTone && styles.chipLabelIssue,
                ]}
              >
                {count}
              </Text>
            </ScalePressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    gap: spacing.sm,
    paddingBottom: spacing.sm + 2,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.xs + 2,
  },
  summaryRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  summaryText: {
    ...tabularNums,
    color: colors.textSecondary,
    flex: 1,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
    letterSpacing: 0.2,
  },
  chipRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  chip: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs + 2,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  chipActive: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent,
  },
  chipIssue: {
    backgroundColor: colors.statusWarn + '14',
    borderColor: colors.statusWarn + '55',
  },
  chipLabel: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  chipLabelActive: {
    color: colors.accent,
  },
  chipLabelIssue: {
    color: colors.statusWarn,
  },
  chipCount: {
    ...tabularNums,
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
  chipCountActive: {
    color: colors.accent,
  },
});
