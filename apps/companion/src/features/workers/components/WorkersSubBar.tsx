import { Ionicons } from '@expo/vector-icons';
import React, { useCallback } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import type {
  SessionGroupMode,
  WorkbenchFacet,
  WorkbenchFacetCounts,
  WorkbenchKindFilter,
} from '@farmslot/protocol';

import type { SegmentedControlOption } from '../../../components/ui/segmented-control-model';
import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import type { WorkerPaneFilter } from '../../../lib/sessions-screen';
import { colors, fonts, radii, spacing, tabularNums } from '../../../lib/theme';
import { workersScreenStyles as styles } from '../styles/workers-screen.styles';
import {
  formatSubBarFilterSummary,
  SESSION_GROUP_OPTIONS,
  type SubBarFilterSummary,
} from '../workers-list-model';

const WorkersSearchRow = React.memo(function WorkersSearchRow({
  sessionQuery,
  filterSummary,
  onChangeSessionQuery,
  onClearSearch,
  onOpenFilters,
}: {
  sessionQuery: string;
  filterSummary: SubBarFilterSummary;
  onChangeSessionQuery: (value: string) => void;
  onClearSearch: () => void;
  onOpenFilters: () => void;
}) {
  return (
    <View testID="companion-sessions-subbar-row-1" style={styles.filterRow}>
      <View style={localStyles.searchBox}>
        <Ionicons name="search-outline" size={14} color={colors.textMuted} />
        <TextInput
          testID="companion-sessions-search"
          accessibilityLabel="Search sessions"
          accessibilityHint="Free text plus pr:, ticket:, branch:, repo:, run:, artifact:, parent:, kind:, lease:, state:active or closed. state: is the last state the gateway observed."
          style={localStyles.searchInput}
          placeholder="Search sessions, pr:, repo:, state:"
          placeholderTextColor={colors.textMuted}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          clearButtonMode="never"
          value={sessionQuery}
          onChangeText={onChangeSessionQuery}
        />
        {sessionQuery.length > 0 ? (
          <Pressable
            testID="companion-sessions-search-clear"
            accessibilityRole="button"
            accessibilityLabel="Clear search"
            hitSlop={8}
            onPress={onClearSearch}
          >
            <Ionicons name="close-circle" size={15} color={colors.textMuted} />
          </Pressable>
        ) : null}
      </View>
      <Pressable
        testID="companion-sessions-filter-trigger"
        accessibilityRole="button"
        accessibilityLabel={`Filter and group sessions, current view ${filterSummary.label}`}
        accessibilityState={{ selected: filterSummary.active }}
        style={[localStyles.filterTrigger, filterSummary.active && styles.filterButtonActive]}
        onPress={onOpenFilters}
      >
        <Ionicons
          name="options-outline"
          size={14}
          color={filterSummary.active ? colors.accent : colors.textSecondary}
        />
        <Text
          style={[
            localStyles.filterTriggerText,
            filterSummary.active && styles.filterButtonTextActive,
          ]}
          numberOfLines={1}
        >
          {filterSummary.label}
        </Text>
        {filterSummary.needsAttentionDot ? (
          <View testID="companion-sessions-filter-attention-dot" style={localStyles.attentionDot} />
        ) : null}
      </Pressable>
    </View>
  );
});

export const WorkersSubBar = React.memo(function WorkersSubBar({
  facet,
  facetCounts,
  kind,
  showsPanes,
  workerFilter,
  workerFilterOptions,
  sessionGroup,
  sessionQuery,
  searchError,
  onOpenFilters,
  onChangeWorkerFilter,
  onChangeSessionGroup,
  onChangeSessionQuery,
}: {
  facet: WorkbenchFacet;
  facetCounts: Readonly<Partial<WorkbenchFacetCounts>>;
  kind: WorkbenchKindFilter;
  showsPanes: boolean;
  workerFilter: WorkerPaneFilter;
  workerFilterOptions: readonly SegmentedControlOption<WorkerPaneFilter>[];
  sessionGroup: SessionGroupMode;
  sessionQuery: string;
  searchError: string;
  onOpenFilters: () => void;
  onChangeWorkerFilter: (value: WorkerPaneFilter) => void;
  onChangeSessionGroup: (value: SessionGroupMode) => void;
  onChangeSessionQuery: (value: string) => void;
}) {
  const filterSummary = formatSubBarFilterSummary({
    facet,
    kind,
    needsYouCount: facetCounts['needs-you'],
    activeFacetCount: facetCounts[facet],
  });
  const handleClearSearch = useCallback(() => {
    onChangeSessionQuery('');
  }, [onChangeSessionQuery]);

  return (
    <View testID="companion-sessions-subbar">
      <WorkersSearchRow
        sessionQuery={sessionQuery}
        filterSummary={filterSummary}
        onChangeSessionQuery={onChangeSessionQuery}
        onClearSearch={handleClearSearch}
        onOpenFilters={onOpenFilters}
      />
      {searchError ? (
        <Text testID="companion-sessions-search-error" style={styles.errorText}>
          {searchError}
        </Text>
      ) : null}
      <View testID="companion-sessions-subbar-row-2" style={styles.filterRow}>
        {showsPanes ? (
          <SegmentedControl
            size="sm"
            options={workerFilterOptions}
            value={workerFilter}
            onChange={onChangeWorkerFilter}
            style={styles.segmentedControl}
          />
        ) : (
          <SegmentedControl
            size="sm"
            options={SESSION_GROUP_OPTIONS}
            value={sessionGroup}
            onChange={onChangeSessionGroup}
            style={styles.segmentedControl}
          />
        )}
      </View>
    </View>
  );
});

const localStyles = StyleSheet.create({
  searchBox: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    flex: 1,
    flexDirection: 'row',
    gap: spacing.xs + 2,
    minHeight: 32,
    minWidth: 0,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: spacing.xs,
  },
  searchInput: {
    color: colors.textPrimary,
    flex: 1,
    fontFamily: fonts.mono,
    fontSize: 12,
    minWidth: 0,
    paddingVertical: 0,
  },
  filterTrigger: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.xs + 1,
    maxWidth: 146,
    minHeight: 32,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  filterTriggerText: {
    ...tabularNums,
    color: colors.textSecondary,
    flexShrink: 1,
    fontFamily: fonts.mono,
    fontSize: 11,
    fontWeight: '600',
  },
  attentionDot: {
    backgroundColor: colors.statusWarn,
    borderRadius: radii.pill,
    height: 6,
    width: 6,
  },
});
