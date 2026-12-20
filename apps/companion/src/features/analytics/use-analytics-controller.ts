import { useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  ANALYTICS_VIEW_FIELDS as F,
  analyticsFilterOptions,
  type AnalyticsMetric,
  type AnalyticsOpsDimensionKey,
  analyticsOpsFilterRows,
  analyticsOpsFilters,
  analyticsQueryParamsForView,
  type AnalyticsQueryResult,
  type AnalyticsRange,
  analyticsViewRangeError,
  type AnalyticsViewSelection,
  type AnalyticsViewTab,
  analyticsWindowExpired,
  clearAnalyticsFilters,
  Methods,
  readAnalyticsSelection,
  selectAnalyticsRange,
  toggleAnalyticsOpsFilter,
  toggleAnalyticsProject,
} from '@farmslot/protocol';
import { type ResourceQuery, resourceQuery } from '@farmslot/protocol/client-cache';

import { useViewState } from '../../components/view-state';
import { useResourceQuery } from '../../hooks/useResourceQuery';
import { useSharedClock } from '../../hooks/useSharedClock';
import { getResourceCache } from '../../lib/resource-cache';
import { spacing } from '../../lib/theme';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useHeldConnection } from '../../store/held-connection';

import { analyticsBody } from './analytics-screen-model';

const WINDOW_CHECK_MS = 60_000;

interface SelectedRead {
  query?: ResourceQuery<AnalyticsQueryResult>;
  invalid: string | null;
}

function selectRead(selection: AnalyticsViewSelection): SelectedRead {
  const invalid = analyticsViewRangeError(selection);
  if (invalid) return { invalid };
  try {
    return {
      query: resourceQuery<AnalyticsQueryResult>(
        Methods.ANALYTICS_QUERY,
        analyticsQueryParamsForView(selection),
      ),
      invalid: null,
    };
  } catch (error) {
    // Route params are user input: a link with a malformed selector is shown as invalid.
    return { invalid: error instanceof Error ? error.message : String(error) };
  }
}

export function useAnalyticsController() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const view = useViewState();
  const connected = useHeldConnection();
  const farm = useWorkspaceRenderAccess() === 'farm';
  const route = view.snapshot();
  const selection = useMemo(() => readAnalyticsSelection(view), [view, route]);
  const { query, invalid } = useMemo(() => selectRead(selection), [selection]);
  const observation = useResourceQuery(farm ? query : undefined);

  // Filter choices stay on screen while another selection loads.
  const lastDimensions = useRef<AnalyticsQueryResult['dimensions']>(undefined);
  if (observation.data) lastDimensions.current = observation.data.dimensions;
  const dimensions = lastDimensions.current;

  const refresh = useCallback(async () => {
    if (query) await getResourceCache()?.retry(query);
  }, [query]);
  const [refreshing, setRefreshing] = useState(false);
  const pullToRefresh = useCallback(() => {
    setRefreshing(true);
    void refresh().finally(() => setRefreshing(false));
  }, [refresh]);

  // Records leave a relative window as time passes, which no gateway change reports.
  const now = useSharedClock(WINDOW_CHECK_MS);
  const expired = connected && analyticsWindowExpired(selection.range, observation, now);
  useEffect(() => {
    if (expired) void refresh();
  }, [expired, now, refresh]);

  const filters = analyticsOpsFilters(selection);
  const ops = selection.view === 'ops';
  const hasFilters = selection.projects.length > 0 || (ops && Object.keys(filters).length > 0);
  return {
    state: {
      bottomPadding: insets.bottom + spacing.xxxl,
      selection,
      metric: view.get(F.metric),
      projectOptions: analyticsFilterOptions(dimensions?.projects ?? [], selection.projects),
      opsFilters: ops && dimensions ? analyticsOpsFilterRows(dimensions, filters) : [],
      hasFilters,
      refreshing,
      observation,
      body: analyticsBody({ selection, hasFilters, invalid, connected, read: observation }),
    },
    actions: {
      setView: (tab: AnalyticsViewTab) => view.set(F.view, tab),
      setRange: (range: AnalyticsRange) =>
        view.update((values) => selectAnalyticsRange(values, range)),
      setMetric: (metric: AnalyticsMetric) => view.set(F.metric, metric, 'replace'),
      toggleProject: (project: string) =>
        view.set(F.projects, toggleAnalyticsProject(selection.projects, project)),
      setProjects: (projects: readonly string[]) => view.set(F.projects, projects),
      toggleOpsFilter: (key: AnalyticsOpsDimensionKey, value: string) =>
        view.update((values) => toggleAnalyticsOpsFilter(values, key, value)),
      clearFilters: () => view.update(clearAnalyticsFilters),
      openRun: (id: string) => router.push({ pathname: '/run/[id]', params: { id } }),
      retry: () => void refresh(),
      pullToRefresh,
    },
  };
}

export type AnalyticsScreenModel = ReturnType<typeof useAnalyticsController>;
