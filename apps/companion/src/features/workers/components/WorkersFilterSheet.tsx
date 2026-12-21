import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { SessionGroupMode, WorkbenchFacet, WorkbenchKindFilter } from '@farmslot/protocol';

import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../../components/BottomSheet';
import type { SegmentedControlOption } from '../../../components/ui/segmented-control-model';
import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import type { WorkerPaneFilter } from '../../../lib/sessions-screen';
import { colors, fonts, radii, spacing, tabularNums } from '../../../lib/theme';
import { KIND_OPTIONS, SESSION_GROUP_OPTIONS, showsKindFilter } from '../workers-list-model';

function FacetFilterSection({
  facet,
  facetOptions,
  onChangeFacet,
}: {
  facet: WorkbenchFacet;
  facetOptions: readonly SegmentedControlOption<WorkbenchFacet>[];
  onChangeFacet: (value: WorkbenchFacet) => void;
}) {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionLabel}>View</Text>
      <View style={styles.facetWrap}>
        {facetOptions.map((option) => {
          const selected = option.value === facet;
          return (
            <Pressable
              key={option.value}
              testID={option.testID}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              style={[styles.facetChip, selected && styles.facetChipActive]}
              onPress={() => onChangeFacet(option.value)}
            >
              <Text style={[styles.facetChipText, selected && styles.facetChipTextActive]}>
                {option.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function TmuxPaneFilterSection({
  workerFilter,
  workerFilterOptions,
  hideIdleShells,
  idleShellCount,
  onChangeWorkerFilter,
  onToggleHideIdleShells,
}: {
  workerFilter: WorkerPaneFilter;
  workerFilterOptions: readonly SegmentedControlOption<WorkerPaneFilter>[];
  hideIdleShells: boolean;
  idleShellCount: number;
  onChangeWorkerFilter: (value: WorkerPaneFilter) => void;
  onToggleHideIdleShells: () => void;
}) {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionLabel}>Tmux panes</Text>
      <SegmentedControl
        size="sm"
        options={workerFilterOptions}
        value={workerFilter}
        onChange={onChangeWorkerFilter}
      />
      <Pressable
        testID="companion-sessions-sheet-hide-idle-shells"
        accessibilityRole="switch"
        accessibilityState={{ checked: hideIdleShells }}
        style={[styles.toggleRow, hideIdleShells && styles.toggleRowActive]}
        onPress={onToggleHideIdleShells}
      >
        <View style={styles.toggleCopy}>
          <Text style={styles.toggleTitle}>Hide idle shells</Text>
          <Text style={styles.toggleSubtitle}>
            {idleShellCount > 0
              ? `${idleShellCount} idle ${idleShellCount === 1 ? 'shell' : 'shells'} in this view`
              : 'No idle shells in this view'}
          </Text>
        </View>
        <Ionicons
          name={hideIdleShells ? 'checkmark-circle' : 'ellipse-outline'}
          size={20}
          color={hideIdleShells ? colors.accent : colors.textMuted}
        />
      </Pressable>
    </View>
  );
}

export const WorkersFilterSheet = React.memo(function WorkersFilterSheet({
  visible,
  facet,
  facetOptions,
  kind,
  showsPanes,
  workerFilter,
  workerFilterOptions,
  hideIdleShells,
  idleShellCount,
  sessionGroup,
  hasActiveFilters,
  onClose,
  onResetFilters,
  onChangeFacet,
  onChangeKind,
  onChangeWorkerFilter,
  onToggleHideIdleShells,
  onChangeSessionGroup,
}: {
  visible: boolean;
  facet: WorkbenchFacet;
  facetOptions: readonly SegmentedControlOption<WorkbenchFacet>[];
  kind: WorkbenchKindFilter;
  showsPanes: boolean;
  workerFilter: WorkerPaneFilter;
  workerFilterOptions: readonly SegmentedControlOption<WorkerPaneFilter>[];
  hideIdleShells: boolean;
  idleShellCount: number;
  sessionGroup: SessionGroupMode;
  hasActiveFilters: boolean;
  onClose: () => void;
  onResetFilters: () => void;
  onChangeFacet: (value: WorkbenchFacet) => void;
  onChangeKind: (value: WorkbenchKindFilter) => void;
  onChangeWorkerFilter: (value: WorkerPaneFilter) => void;
  onToggleHideIdleShells: () => void;
  onChangeSessionGroup: (value: SessionGroupMode) => void;
}) {
  const header = (
    <BottomSheetHeader
      title="Filter & Group"
      subtitle="Narrow sessions by view, kind, or layout"
      actions={
        hasActiveFilters ? (
          <Pressable
            testID="companion-sessions-filter-reset"
            accessibilityRole="button"
            style={styles.resetButton}
            onPress={onResetFilters}
          >
            <Text style={styles.resetText}>Reset</Text>
          </Pressable>
        ) : null
      }
      onClose={onClose}
      closeLabel="Done"
      closeTestID="companion-sessions-filter-done"
    />
  );

  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      presentation="modal"
      header={header}
      testID="companion-sessions-filter-sheet"
      accessibilityLabel="Filter and group sessions"
    >
      <BottomSheetScrollView contentContainerStyle={styles.content}>
        <FacetFilterSection
          facet={facet}
          facetOptions={facetOptions}
          onChangeFacet={onChangeFacet}
        />
        {showsKindFilter(facet, kind) ? (
          <View style={styles.section}>
            <Text style={styles.sectionLabel}>Kind</Text>
            <SegmentedControl
              size="sm"
              options={KIND_OPTIONS}
              value={kind}
              onChange={onChangeKind}
            />
          </View>
        ) : null}
        {showsPanes ? (
          <TmuxPaneFilterSection
            workerFilter={workerFilter}
            workerFilterOptions={workerFilterOptions}
            hideIdleShells={hideIdleShells}
            idleShellCount={idleShellCount}
            onChangeWorkerFilter={onChangeWorkerFilter}
            onToggleHideIdleShells={onToggleHideIdleShells}
          />
        ) : (
          <View style={styles.section}>
            <Text style={styles.sectionLabel}>Group by</Text>
            <SegmentedControl
              size="sm"
              options={SESSION_GROUP_OPTIONS}
              value={sessionGroup}
              onChange={onChangeSessionGroup}
            />
          </View>
        )}
      </BottomSheetScrollView>
    </BottomSheet>
  );
});

const styles = StyleSheet.create({
  content: {
    gap: spacing.xl,
    paddingBottom: spacing.xl,
    paddingHorizontal: spacing.xl,
    paddingTop: spacing.lg,
  },
  section: {
    gap: spacing.md,
  },
  sectionLabel: {
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.4,
    textTransform: 'uppercase',
  },
  facetWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  facetChip: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 1,
  },
  facetChipActive: {
    backgroundColor: colors.accent + '18',
    borderColor: colors.accent,
  },
  facetChipText: {
    ...tabularNums,
    color: colors.textSecondary,
    fontFamily: fonts.mono,
    fontSize: 12,
    fontWeight: '600',
  },
  facetChipTextActive: {
    color: colors.accent,
  },
  toggleRow: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  toggleRowActive: {
    borderColor: colors.accent + '66',
  },
  toggleCopy: {
    flex: 1,
    gap: 2,
  },
  toggleTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeSm + 1,
    fontWeight: '600',
  },
  toggleSubtitle: {
    ...tabularNums,
    color: colors.textMuted,
    fontFamily: fonts.mono,
    fontSize: 11,
  },
  resetButton: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  resetText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
});
