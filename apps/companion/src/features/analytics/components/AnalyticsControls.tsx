import React from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import { ANALYTICS_VIEW_TABS, analyticsOptionLabel } from '@farmslot/protocol';

import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import { analyticsRangeOptions, customRangeLabel } from '../analytics-screen-model';
import { analyticsStyles as styles } from '../styles/analytics.styles';
import type { AnalyticsScreenModel } from '../use-analytics-controller';

const VIEW_OPTIONS = ANALYTICS_VIEW_TABS.map((id) => ({
  value: id,
  label: analyticsOptionLabel(id),
  testID: `analytics-view-${id}`,
}));

function Chip({
  filter,
  label,
  selected,
  testID,
  onPress,
}: {
  filter: string;
  label: string;
  selected: boolean;
  testID: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={`${filter}: ${label}`}
      accessibilityState={{ selected }}
      hitSlop={{ top: 6, bottom: 6 }}
      style={[styles.chip, selected && styles.chipSelected]}
      onPress={onPress}
    >
      <Text numberOfLines={1} style={[styles.chipText, selected && styles.chipTextSelected]}>
        {label}
      </Text>
    </Pressable>
  );
}

/** One filter per line, scrolling sideways so a long list never pushes the figures down. */
function ChipRow({
  id,
  label,
  options,
  selected,
  onSelect,
  onClear,
}: {
  id: string;
  label: string;
  options: readonly string[];
  selected: readonly string[];
  onSelect: (value: string) => void;
  onClear: () => void;
}) {
  return (
    <View style={styles.filterRow}>
      <Text style={styles.filterLabel}>{label}</Text>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.chipScroll}
        contentContainerStyle={styles.chips}
      >
        <Chip
          filter={label}
          label="All"
          testID={`analytics-${id}-all`}
          selected={selected.length === 0}
          onPress={onClear}
        />
        {options.map((option) => (
          <Chip
            key={option}
            filter={label}
            label={option}
            testID={`analytics-${id}-${option}`}
            selected={selected.includes(option)}
            onPress={() => onSelect(option)}
          />
        ))}
      </ScrollView>
    </View>
  );
}

export function AnalyticsControls({ state, actions }: AnalyticsScreenModel) {
  const { selection, projectOptions, opsFilters } = state;
  const customRange = customRangeLabel(selection);
  return (
    <View style={styles.controls}>
      <SegmentedControl
        testID="analytics-view"
        options={VIEW_OPTIONS}
        value={selection.view}
        onChange={actions.setView}
      />
      <SegmentedControl
        testID="analytics-range"
        options={analyticsRangeOptions(selection.range)}
        value={selection.range}
        onChange={actions.setRange}
      />
      {customRange ? <Text style={styles.muted}>{customRange}</Text> : null}
      {projectOptions.length ? (
        <ChipRow
          id="project"
          label="Project"
          options={projectOptions}
          selected={selection.projects}
          onSelect={actions.toggleProject}
          onClear={() => actions.setProjects([])}
        />
      ) : null}
      {opsFilters.map(({ key, label, active, options }) => (
        <ChipRow
          key={key}
          id={key}
          label={label}
          options={options}
          selected={active ? [active] : []}
          onSelect={(value) => actions.toggleOpsFilter(key, value)}
          onClear={() => actions.toggleOpsFilter(key, '')}
        />
      ))}
      {state.hasFilters ? (
        <Pressable
          testID="analytics-clear-filters"
          accessibilityRole="button"
          hitSlop={10}
          onPress={actions.clearFilters}
        >
          <Text style={styles.link}>Clear filters</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
