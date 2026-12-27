import React from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import type { EvalFilterGroup } from '@farmslot/protocol';

import { InlineSearchInput } from '../../../components/InlineSearchInput';
import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import type { CollapsibleSearchBinding } from '../../../components/use-collapsible-header-scroll';
import { triggerSelectionHaptic } from '../../../lib/haptics';
import { evalsFilterStyles as styles } from '../styles/evals-filters.styles';
import type { EvalsResultsMode, EvalsScreenModel, EvalsSegment } from '../use-evals-controller';

const SEGMENTS: readonly {
  value: EvalsSegment;
  label: string;
  accessibilityLabel?: string;
  testID: string;
}[] = [
  { value: 'datasets', label: 'Datasets', testID: 'evals-segment-datasets' },
  {
    value: 'results',
    label: 'Results',
    accessibilityLabel: 'Live and Scorecards',
    testID: 'evals-segment-results',
  },
];
const MODES: readonly {
  value: EvalsResultsMode;
  label: string;
  accessibilityLabel?: string;
  testID: string;
}[] = [
  { value: 'live', label: 'Live', accessibilityLabel: 'Live matrix', testID: 'evals-mode-live' },
  { value: 'eval', label: 'Scorecards', testID: 'evals-mode-scorecards' },
];

function Chip({
  label,
  selected,
  testID,
  accessibilityLabel,
  onPress,
}: {
  label: string;
  selected: boolean;
  testID: string;
  accessibilityLabel: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected }}
      hitSlop={{ top: 6, bottom: 6 }}
      style={[styles.chip, selected && styles.chipSelected]}
      onPress={() => {
        triggerSelectionHaptic();
        onPress();
      }}
    >
      <Text numberOfLines={1} style={[styles.chipText, selected && styles.chipTextSelected]}>
        {label}
      </Text>
    </Pressable>
  );
}

function FilterChips({ group, model }: { group: EvalFilterGroup; model: EvalsScreenModel }) {
  const selected = model.filters.value(group);
  const { key } = group.field;
  return (
    <View style={styles.group}>
      <Text style={styles.groupLabel}>{group.label}</Text>
      {[{ value: '', label: 'All' }, ...group.options].map(({ value, label }) => (
        <Chip
          key={value}
          testID={`evals-filter-${key}-${value || 'all'}`}
          accessibilityLabel={`${group.label}: ${label}`}
          label={label}
          selected={selected === value}
          onPress={() => model.actions.setFilter(group, value)}
        />
      ))}
    </View>
  );
}

/** Where you are in Evals, and what the list below shows: two rows and one line of chips. */
export function EvalsSubBar({
  model,
  search,
}: {
  model: EvalsScreenModel;
  search: CollapsibleSearchBinding;
}) {
  const { state, filters, actions } = model;
  return (
    <View style={styles.bar}>
      <View style={styles.nav}>
        <SegmentedControl
          size="sm"
          style={styles.navControl}
          options={SEGMENTS}
          value={state.segment}
          onChange={actions.setSegment}
        />
        {state.segment === 'results' ? (
          <SegmentedControl
            size="sm"
            style={styles.navControl}
            options={MODES}
            value={state.mode}
            onChange={actions.setMode}
          />
        ) : null}
      </View>
      <InlineSearchInput
        testID="evals-search"
        style={styles.search}
        value={filters.search}
        onChangeText={actions.setSearch}
        placeholder={filters.placeholder}
        search={search}
      />
      {filters.groups.length ? (
        <ScrollView
          key={state.openList}
          testID="evals-filters"
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.groups}
        >
          {filters.groups.map((group) => (
            <FilterChips key={group.field.key} group={group} model={model} />
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
}
