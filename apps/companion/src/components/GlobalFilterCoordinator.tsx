import { useEffect, useRef } from 'react';

import { useDecisionStore } from '../store/decisions';
import { buildGlobalFilterSources, useFilterStore } from '../store/filters';
import { useFleetStore } from '../store/fleet';
import { useRunStore } from '../store/runs';

const FILTER_SOURCE_SYNC_DEBOUNCE_MS = 200;
const FILTER_SOURCE_SYNC_MAX_WAIT_MS = 1000;

export function GlobalFilterCoordinator() {
  const decisions = useDecisionStore((s) => s.decisions);
  const fleet = useFleetStore((s) => s.fleet);
  const runs = useRunStore((s) => s.runs);
  const initFilters = useFilterStore((s) => s.init);
  const setAvailable = useFilterStore((s) => s.setAvailable);
  const latestRef = useRef({ decisions, fleet, runs, setAvailable });
  latestRef.current = { decisions, fleet, runs, setAvailable };
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const maxWaitTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    void initFilters();
  }, [initFilters]);

  useEffect(() => {
    const flush = () => {
      if (debounceTimerRef.current !== undefined) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
      if (maxWaitTimerRef.current !== undefined) {
        clearTimeout(maxWaitTimerRef.current);
        maxWaitTimerRef.current = undefined;
      }
      const { decisions: d, fleet: f, runs: r, setAvailable: sync } = latestRef.current;
      sync(
        buildGlobalFilterSources({
          slots: f?.slots ?? [],
          runs: r,
          decisions: d,
        }),
      );
    };

    if (debounceTimerRef.current !== undefined) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(flush, FILTER_SOURCE_SYNC_DEBOUNCE_MS);
    if (maxWaitTimerRef.current === undefined) {
      maxWaitTimerRef.current = setTimeout(flush, FILTER_SOURCE_SYNC_MAX_WAIT_MS);
    }
  }, [decisions, fleet, runs, setAvailable]);

  useEffect(
    () => () => {
      if (debounceTimerRef.current !== undefined) clearTimeout(debounceTimerRef.current);
      if (maxWaitTimerRef.current !== undefined) clearTimeout(maxWaitTimerRef.current);
    },
    [],
  );

  return null;
}
