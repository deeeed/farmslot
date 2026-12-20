import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import {
  SESSION_GROUP_LABELS,
  SESSION_GROUP_MODES,
  type SessionGroupMode,
  type WorkbenchFacet,
  type WorkbenchKindFilter,
} from '@farmslot/protocol';

import type { SegmentedControlOption } from '../../../components/ui/segmented-control-model';
import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import type { WorkerPaneFilter } from '../../../lib/sessions-screen';
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { workersScreenStyles as styles } from '../styles/workers-screen.styles';
import { KIND_OPTIONS, showsKindFilter } from '../workers-list-model';

const GROUP_OPTIONS: readonly SegmentedControlOption<SessionGroupMode>[] = SESSION_GROUP_MODES.map(
  (mode) => ({
    value: mode,
    label: SESSION_GROUP_LABELS[mode],
    testID: `companion-sessions-group-${mode}`,
  }),
);

/** Six facets with counts do not fit a phone's width, so they scroll sideways. */
function FacetChips({
  options,
  value,
  onChange,
}: {
  options: readonly SegmentedControlOption<WorkbenchFacet>[];
  value: WorkbenchFacet;
  onChange: (value: WorkbenchFacet) => void;
}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      style={styles.chipScroll}
      contentContainerStyle={styles.chipRow}
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value}
            testID={option.testID}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            style={[styles.chip, selected && styles.filterButtonActive]}
            onPress={() => onChange(option.value)}
          >
            <Text style={[styles.filterButtonText, selected && styles.filterButtonTextActive]}>
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

export const WorkersSubBar = React.memo(function WorkersSubBar({
  facet,
  facetOptions,
  kind,
  showsPanes,
  workerFilter,
  workerFilterOptions,
  sessionGroup,
  sessionQuery,
  searchError,
  onChangeFacet,
  onChangeKind,
  onChangeWorkerFilter,
  onChangeSessionGroup,
  onChangeSessionQuery,
}: {
  facet: WorkbenchFacet;
  facetOptions: readonly SegmentedControlOption<WorkbenchFacet>[];
  kind: WorkbenchKindFilter;
  showsPanes: boolean;
  workerFilter: WorkerPaneFilter;
  workerFilterOptions: readonly SegmentedControlOption<WorkerPaneFilter>[];
  sessionGroup: SessionGroupMode;
  sessionQuery: string;
  searchError: string;
  onChangeFacet: (value: WorkbenchFacet) => void;
  onChangeKind: (value: WorkbenchKindFilter) => void;
  onChangeWorkerFilter: (value: WorkerPaneFilter) => void;
  onChangeSessionGroup: (value: SessionGroupMode) => void;
  onChangeSessionQuery: (value: string) => void;
}) {
  return (
    <>
      <FacetChips options={facetOptions} value={facet} onChange={onChangeFacet} />
      {showsKindFilter(facet, kind) ? (
        <View style={styles.filterRow}>
          <SegmentedControl
            size="sm"
            options={KIND_OPTIONS}
            value={kind}
            onChange={onChangeKind}
            style={styles.segmentedControl}
          />
        </View>
      ) : null}
      <View style={styles.filterRow}>
        <TextInput
          testID="companion-sessions-search"
          accessibilityLabel="Search sessions"
          accessibilityHint="Free text plus pr:, ticket:, branch:, repo:, run:, artifact:, parent:, kind:, lease:, state:active or closed. state: is the last state the gateway observed."
          style={localStyles.searchInput}
          placeholder="Search sessions, pr:, ticket:, repo:, state:"
          placeholderTextColor={colors.textMuted}
          autoCapitalize="none"
          autoCorrect={false}
          clearButtonMode="while-editing"
          value={sessionQuery}
          onChangeText={onChangeSessionQuery}
        />
      </View>
      {searchError ? (
        <Text testID="companion-sessions-search-error" style={styles.errorText}>
          {searchError}
        </Text>
      ) : null}
      <View style={styles.filterRow}>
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
            options={GROUP_OPTIONS}
            value={sessionGroup}
            onChange={onChangeSessionGroup}
            style={styles.segmentedControl}
          />
        )}
      </View>
    </>
  );
});

const localStyles = StyleSheet.create({
  searchInput: {
    flex: 1,
    backgroundColor: colors.bgCard,
    borderRadius: radii.md,
    color: colors.textPrimary,
    fontFamily: fonts.mono,
    fontSize: 12,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
});
