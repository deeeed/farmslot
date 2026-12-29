import React from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';

import {
  EVAL_LIVE_GROUPING_LABELS,
  EVAL_LIVE_GROUPINGS,
  type EvalFilterGroup,
} from '@farmslot/protocol';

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
    accessibilityLabel: 'Results by case or by setup',
    testID: 'evals-segment-results',
  },
];
const MODES: readonly {
  value: EvalsResultsMode;
  label: string;
  accessibilityLabel?: string;
  testID: string;
}[] = [
  { value: 'live', label: 'Cases', testID: 'evals-mode-live' },
  { value: 'eval', label: 'By setup', testID: 'evals-mode-scorecards' },
];
/** One line under the large title, for the open half of the results. */
export const MODE_HINTS: Record<EvalsResultsMode, string> = {
  live: 'Every trial under the task it ran, with what changed on each relaunch.',
  eval: 'How each runner, model and harness scores over its trials, with and without recipes.',
};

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

/** How the live trials are grouped, the way to one group, and folding all of them. */
function LiveChips({ model, onJump }: { model: EvalsScreenModel; onJump: () => void }) {
  const { state, actions } = model;
  const { live, groups } = state.rows;
  const anyOpen = live.some((item) => item.kind === 'group' && item.open);
  const noun = state.grouping === 'case' ? 'case' : 'batch';
  return (
    <View style={styles.group}>
      {EVAL_LIVE_GROUPINGS.map((grouping) => (
        <Chip
          key={grouping}
          testID={`evals-group-${grouping}`}
          accessibilityLabel={`Group trials ${EVAL_LIVE_GROUPING_LABELS[grouping].toLowerCase()}`}
          label={EVAL_LIVE_GROUPING_LABELS[grouping]}
          selected={state.grouping === grouping}
          onPress={() => actions.setGrouping(grouping)}
        />
      ))}
      {groups.length > 1 ? (
        <Chip
          testID="evals-jump"
          accessibilityLabel={`Jump to a ${noun}`}
          label={`Jump to ${noun}…`}
          selected={false}
          onPress={onJump}
        />
      ) : null}
      {groups.length ? (
        <Chip
          testID="evals-fold-all"
          accessibilityLabel={anyOpen ? 'Collapse all groups' : 'Expand all groups'}
          label={anyOpen ? 'Collapse all' : 'Expand all'}
          selected={false}
          onPress={() => actions.setAllGroups(anyOpen ? 'closed' : 'open')}
        />
      ) : null}
    </View>
  );
}

/** Where you are in Evals, and what the list below shows: two rows and one line of chips. */
export function EvalsSubBar({
  model,
  search,
  onJump,
}: {
  model: EvalsScreenModel;
  onJump: () => void;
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
          {state.openList === 'live' ? <LiveChips model={model} onJump={onJump} /> : null}
          {filters.groups.map((group) => (
            <FilterChips key={group.field.key} group={group} model={model} />
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
}
