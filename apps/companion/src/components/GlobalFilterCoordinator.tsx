import { useEffect } from 'react';

import type { PendingDecision, RunListRow, SlotStatus } from '@farmslot/protocol';

import { useDecisionStore } from '../store/decisions';
import { buildGlobalFilterSources, type FilterSource, useFilterStore } from '../store/filters';
import { useFleetStore } from '../store/fleet';
import { useRunStore } from '../store/runs';

const FILTER_SOURCE_SYNC_DEBOUNCE_MS = 200;
const FILTER_SOURCE_SYNC_MAX_WAIT_MS = 1000;
const EMPTY_SLOTS: SlotStatus[] = [];

export interface GlobalFilterSyncDeps {
  getDecisions: () => PendingDecision[];
  subscribeDecisions: (listener: () => void) => () => void;
  getSlots: () => SlotStatus[];
  subscribeFleet: (listener: () => void) => () => void;
  getRuns: () => RunListRow[];
  subscribeRuns: (listener: () => void) => () => void;
  initFilters: () => Promise<void> | void;
  setAvailable: (sources: FilterSource[]) => void;
  debounceMs?: number;
  maxWaitMs?: number;
}

function sameFilterSourceList(
  left: readonly FilterSource[],
  right: readonly FilterSource[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (
      left[index]!.project !== right[index]!.project ||
      left[index]!.machine !== right[index]!.machine
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Imperatively synchronizes available global filter options from decisions, fleet, and runs
 * without mounting React store subscriptions at the root layout.
 */
export function startGlobalFilterSync(deps: GlobalFilterSyncDeps): () => void {
  const debounceMs = deps.debounceMs ?? FILTER_SOURCE_SYNC_DEBOUNCE_MS;
  const maxWaitMs = deps.maxWaitMs ?? FILTER_SOURCE_SYNC_MAX_WAIT_MS;
  let disposed = false;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let maxWaitTimer: ReturnType<typeof setTimeout> | undefined;
  let lastDecisions: PendingDecision[] | undefined;
  let lastSlots: SlotStatus[] | undefined;
  let lastRuns: RunListRow[] | undefined;
  let lastPushedSources: FilterSource[] | null = null;

  const clearTimers = () => {
    if (debounceTimer !== undefined) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    if (maxWaitTimer !== undefined) {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = undefined;
    }
  };

  const flush = () => {
    clearTimers();
    if (disposed) return;
    const decisions = deps.getDecisions();
    const slots = deps.getSlots();
    const runs = deps.getRuns();
    lastDecisions = decisions;
    lastSlots = slots;
    lastRuns = runs;
    const nextSources = buildGlobalFilterSources({ slots, runs, decisions });
    if (lastPushedSources && sameFilterSourceList(lastPushedSources, nextSources)) {
      return;
    }
    lastPushedSources = nextSources;
    deps.setAvailable(nextSources);
  };

  const schedule = () => {
    if (disposed) return;
    const decisions = deps.getDecisions();
    const slots = deps.getSlots();
    const runs = deps.getRuns();
    if (decisions === lastDecisions && slots === lastSlots && runs === lastRuns) {
      return;
    }
    if (debounceTimer !== undefined) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(flush, debounceMs);
    if (maxWaitTimer === undefined) {
      maxWaitTimer = setTimeout(flush, maxWaitMs);
    }
  };

  void deps.initFilters();
  schedule();

  const stopDecisions = deps.subscribeDecisions(schedule);
  const stopFleet = deps.subscribeFleet(schedule);
  const stopRuns = deps.subscribeRuns(schedule);

  return () => {
    disposed = true;
    clearTimers();
    stopDecisions();
    stopFleet();
    stopRuns();
  };
}

export function GlobalFilterCoordinator() {
  useEffect(
    () =>
      startGlobalFilterSync({
        getDecisions: () => useDecisionStore.getState().decisions,
        subscribeDecisions: useDecisionStore.subscribe,
        getSlots: () => useFleetStore.getState().fleet?.slots ?? EMPTY_SLOTS,
        subscribeFleet: useFleetStore.subscribe,
        getRuns: () => useRunStore.getState().runs,
        subscribeRuns: useRunStore.subscribe,
        initFilters: () => useFilterStore.getState().init(),
        setAvailable: (sources) => useFilterStore.getState().setAvailable(sources),
      }),
    [],
  );

  return null;
}
