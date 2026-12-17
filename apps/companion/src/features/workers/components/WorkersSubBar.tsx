import React from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';

import {
  SESSION_GROUP_LABELS,
  SESSION_GROUP_MODES,
  type SessionGroupMode,
} from '@farmslot/protocol';

import type { SegmentedControlOption } from '../../../components/ui/segmented-control-model';
import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import type { SessionTransportFilter, WorkerPaneFilter } from '../../../lib/sessions-screen';
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { workersScreenStyles as styles } from '../styles/workers-screen.styles';

const GROUP_OPTIONS: readonly SegmentedControlOption<SessionGroupMode>[] = SESSION_GROUP_MODES.map(
  (mode) => ({
    value: mode,
    label: SESSION_GROUP_LABELS[mode],
    testID: `companion-sessions-group-${mode}`,
  }),
);

export const WorkersSubBar = React.memo(function WorkersSubBar({
  transportFilter,
  transportOptions,
  workerFilter,
  workerFilterOptions,
  sessionGroup,
  sessionQuery,
  searchError,
  onChangeTransportFilter,
  onChangeWorkerFilter,
  onChangeSessionGroup,
  onChangeSessionQuery,
}: {
  transportFilter: SessionTransportFilter;
  transportOptions: readonly SegmentedControlOption<SessionTransportFilter>[];
  workerFilter: WorkerPaneFilter;
  workerFilterOptions: readonly SegmentedControlOption<WorkerPaneFilter>[];
  sessionGroup: SessionGroupMode;
  sessionQuery: string;
  searchError: string;
  onChangeTransportFilter: (value: SessionTransportFilter) => void;
  onChangeWorkerFilter: (value: WorkerPaneFilter) => void;
  onChangeSessionGroup: (value: SessionGroupMode) => void;
  onChangeSessionQuery: (value: string) => void;
}) {
  return (
    <>
      <View style={styles.filterRow}>
        <SegmentedControl
          size="sm"
          options={transportOptions}
          value={transportFilter}
          onChange={onChangeTransportFilter}
          style={styles.segmentedControl}
        />
      </View>
      {transportFilter !== 'tmux' ? (
        <>
          <View style={styles.filterRow}>
            <TextInput
              testID="companion-sessions-search"
              accessibilityLabel="Search Chat sessions"
              accessibilityHint="Free text plus pr:, ticket:, branch:, repo:, artifact:, parent:, state:active or closed. state: is the last state the gateway observed."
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
            <SegmentedControl
              size="sm"
              options={GROUP_OPTIONS}
              value={sessionGroup}
              onChange={onChangeSessionGroup}
              style={styles.segmentedControl}
            />
          </View>
        </>
      ) : null}
      {transportFilter !== 'native' ? (
        <View style={styles.filterRow}>
          <SegmentedControl
            size="sm"
            options={workerFilterOptions}
            value={workerFilter}
            onChange={onChangeWorkerFilter}
            style={styles.segmentedControl}
          />
        </View>
      ) : null}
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
