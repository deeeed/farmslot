import React from 'react';
import { Pressable, Text, View } from 'react-native';

import { InlineSearchInput } from '../../../components/InlineSearchInput';
import { SegmentedControl } from '../../../components/ui/SegmentedControl';
import type { CollapsibleSearchBinding } from '../../../components/use-collapsible-header-scroll';
import { RUNS_SCOPE_OPTIONS, type RunsScopeTab } from '../runs-list-model';
import { runsScreenStyles as styles } from '../styles/runs-screen.styles';

export interface RunsScopeBarProps {
  scopeSummary: string;
  runFilterCount: number;
  runsTab: RunsScopeTab;
  searchQuery: string;
  onOpenFilters: () => void;
  onOpenEvals: () => void;
  onChangeScope: (next: RunsScopeTab) => void;
  onChangeSearchQuery: (query: string) => void;
  search?: CollapsibleSearchBinding;
}

export const RunsScopeBar = React.memo(function RunsScopeBar({
  scopeSummary,
  runFilterCount,
  runsTab,
  searchQuery,
  onOpenFilters,
  onOpenEvals,
  onChangeScope,
  onChangeSearchQuery,
  search,
}: RunsScopeBarProps) {
  return (
    <View style={styles.scopeBarWrap}>
      <View style={styles.scopeBar}>
        <Text style={styles.scopeMeta} numberOfLines={1}>
          {scopeSummary}
        </Text>
        <View style={styles.scopeActions}>
          <Pressable
            testID="companion-runs-evals"
            accessibilityRole="button"
            accessibilityLabel="Open Evals"
            style={styles.scopeToggle}
            onPress={onOpenEvals}
          >
            <Text style={styles.scopeToggleText}>Evals</Text>
          </Pressable>
          <Pressable
            style={[styles.scopeToggle, runFilterCount > 0 && styles.scopeToggleActive]}
            onPress={onOpenFilters}
          >
            <Text
              style={[styles.scopeToggleText, runFilterCount > 0 && styles.scopeToggleTextActive]}
            >
              {runFilterCount > 0 ? `Refine (${runFilterCount})` : 'Refine'}
            </Text>
          </Pressable>
          <SegmentedControl
            size="sm"
            options={RUNS_SCOPE_OPTIONS}
            value={runsTab === 'history' ? 'all' : runsTab}
            onChange={onChangeScope}
            style={styles.scopeSegment}
          />
        </View>
      </View>
      {runsTab === 'history' ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Show every run, not only finished ones"
          style={[styles.scopeToggle, styles.scopeToggleActive, styles.finishedOnly]}
          testID="companion-runs-finished-only"
          onPress={() => onChangeScope('all')}
        >
          <Text style={[styles.scopeToggleText, styles.scopeToggleTextActive]}>
            Finished only ×
          </Text>
        </Pressable>
      ) : null}
      <InlineSearchInput
        testID="companion-runs-search"
        value={searchQuery}
        onChangeText={onChangeSearchQuery}
        placeholder="Search runs, tickets, branches, slots…"
        search={search}
      />
    </View>
  );
});
