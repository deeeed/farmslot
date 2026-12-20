import { useMemo, useRef } from 'react';

import { type RunFamilyGroup, type RunListRow, selectRunList } from '@farmslot/protocol';

import { filterRunsByQuery } from '../../lib/list-search-filter';
import { selectCompanionRunList } from '../../lib/run-list-selection';
import type { GlobalFilters } from '../../store/filters';
import type { RunFilters } from '../../store/run-filters';

import {
  buildRunsListRows,
  formatRunsScopeSummary,
  type RunsListRow,
  type RunsScopeTab,
  selectRecentFamilyShortcuts,
} from './runs-list-model';

export interface UseRunsListDataInput {
  focused: boolean;
  authorityEpoch: number;
  runs: readonly RunListRow[];
  filters: GlobalFilters;
  hasFilters: boolean;
  runFilters: RunFilters;
  runFilterCount: number;
  slotMachines: ReadonlyMap<string, string>;
  scope: RunsScopeTab;
  deferredSearchQuery: string;
}

export interface RunsListData {
  listRuns: readonly RunListRow[];
  filteredRunsCount: number;
  recentFamilyShortcuts: RunFamilyGroup[];
  runRows: RunsListRow[];
  scopeSummary: string;
  hasSearchQuery: boolean;
}

export function useRunsListData({
  focused,
  authorityEpoch,
  runs,
  filters,
  hasFilters,
  runFilters,
  runFilterCount,
  slotMachines,
  scope,
  deferredSearchQuery,
}: UseRunsListDataInput): RunsListData {
  // Latch list inputs while blurred so background store churn skips filter/sort/group work;
  // reset on authorityEpoch changes so switching accounts while blurred never retains stale runs.
  const focusedInputsRef = useRef({
    epoch: authorityEpoch,
    runs,
    filters,
    runFilters,
    slotMachines,
    scope,
    deferredSearchQuery,
  });
  if (focused || focusedInputsRef.current.epoch !== authorityEpoch) {
    focusedInputsRef.current = {
      epoch: authorityEpoch,
      runs,
      filters,
      runFilters,
      slotMachines,
      scope,
      deferredSearchQuery,
    };
  }
  const {
    runs: listRuns,
    filters: listFilters,
    runFilters: listRunFilters,
    slotMachines: listSlotMachines,
    scope: listScope,
    deferredSearchQuery: listSearchQuery,
  } = focusedInputsRef.current;

  const filteredRuns = useMemo(
    () =>
      selectRunList(listRuns, {
        scope: 'all',
        projects: listFilters.projects,
        machines: listFilters.machines,
        slotMachines: listSlotMachines,
      }),
    [listFilters, listRuns, listSlotMachines],
  );
  const hasSearchQuery = listSearchQuery.trim().length > 0;
  const scopedVisibleRuns = useMemo(
    () =>
      selectCompanionRunList(listRuns, {
        ...listRunFilters,
        search: '', // Applied below: this screen also finds a run by its branch, project or id.
        scope: listScope,
        projects: listFilters.projects,
        machines: listFilters.machines,
        slotMachines: listSlotMachines,
        includeSupersededPrepare: hasSearchQuery,
      }),
    [hasSearchQuery, listFilters, listRunFilters, listRuns, listScope, listSlotMachines],
  );
  const visibleRuns = useMemo(
    () => filterRunsByQuery(scopedVisibleRuns, listSearchQuery),
    [scopedVisibleRuns, listSearchQuery],
  );
  const recentFamilyShortcuts = useMemo(
    () => selectRecentFamilyShortcuts(filteredRuns, listRunFilters.lane),
    [filteredRuns, listRunFilters.lane],
  );
  const runRows = useMemo<RunsListRow[]>(() => buildRunsListRows(visibleRuns), [visibleRuns]);
  const scopeSummary = useMemo(
    () =>
      formatRunsScopeSummary({
        runs: filteredRuns,
        hasFilters,
        hasSearchQuery,
        runFilterCount,
        shownCount: visibleRuns.length,
      }),
    [filteredRuns, hasFilters, hasSearchQuery, runFilterCount, visibleRuns.length],
  );

  return {
    listRuns,
    filteredRunsCount: filteredRuns.length,
    recentFamilyShortcuts,
    runRows,
    scopeSummary,
    hasSearchQuery,
  };
}
