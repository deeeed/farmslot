import { useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  clearEvalFilterGroups,
  clearEvalListFilters,
  EVAL_BENCH_COMPARE,
  EVAL_BENCH_VIEW,
  EVAL_DATASET_VIEW,
  EVAL_FILTER_VIEW,
  EVAL_LIVE_VIEW,
  EVAL_PLAN_STATE,
  type EvalBenchComparison,
  type EvalBenchResult,
  type EvalDatasetGetResult,
  type EvalDatasetListResult,
  type EvalFilterGroup,
  evalLinkedPlan,
  type EvalLiveGrouping,
  type EvalsTab,
  evalsTab,
  Methods,
  openEvalDatasetLaunch,
  openEvalsResults,
  openEvalsTab,
  setAllEvalGroups,
  setEvalGrouping,
  setEvalGroupOpen,
  type ViewStateContext,
} from '@farmslot/protocol';
import { type ResourceQuery, resourceQuery } from '@farmslot/protocol/client-cache';

import { useViewState } from '../../components/view-state';
import { useResourceQuery } from '../../hooks/useResourceQuery';
import { getResourceCache } from '../../lib/resource-cache';
import { openNativeRunHistory, retryNativeRuns } from '../../lib/run-collections';
import { spacing } from '../../lib/theme';
import { useWorkspaceRenderAccess } from '../../lib/use-workspace-render-access';
import { useRunStore } from '../../store/runs';

import { toggleComparedTrial } from './compared-trials';
import { type EvalsList, evalsListModel } from './evals-lists';
import { linkedPlanProblem } from './launch-eval-dataset';

export type EvalsSegment = 'datasets' | 'results';
export type EvalsResultsMode = ReturnType<typeof EVAL_DATASET_VIEW.mode.read>;

const LIST_QUERY = resourceQuery<EvalDatasetListResult>(Methods.EVAL_DATASET_LIST, {});
const BENCH_QUERY = resourceQuery<EvalBenchResult>(Methods.EVAL_BENCH_GET, {});
/** The same links as Command Center: Launch is a sheet over Datasets here. */
function useEvalsReads(farm: boolean, tab: EvalsTab, datasetId: string, compared: string) {
  const datasets = farm && tab !== 'results';
  const list = useResourceQuery(datasets && !datasetId ? LIST_QUERY : undefined);
  const detailQuery = useMemo(
    () =>
      datasets && datasetId
        ? resourceQuery<EvalDatasetGetResult>(Methods.EVAL_DATASET_GET, { datasetId })
        : undefined,
    [datasets, datasetId],
  );
  const benchQuery = farm && tab === 'results' ? BENCH_QUERY : undefined;
  const comparisonQuery = useMemo(
    () =>
      benchQuery && compared
        ? resourceQuery<EvalBenchComparison>(Methods.EVAL_BENCH_COMPARISON_GET, {
            runIds: compared.split('\n'),
          })
        : undefined,
    [benchQuery, compared],
  );
  return {
    list,
    detail: useResourceQuery(detailQuery),
    bench: useResourceQuery(benchQuery),
    comparison: useResourceQuery(comparisonQuery),
    queries: [datasets && !datasetId ? LIST_QUERY : undefined, detailQuery, benchQuery],
  };
}

type EvalsReads = ReturnType<typeof useEvalsReads>;

/** The open list under the link's search and filters. */
function useEvalsList(list: EvalsList, view: ViewStateContext, reads: EvalsReads) {
  const runs = useRunStore((state) => state.runs);
  const link = view.snapshot();
  const datasets = reads.list.data?.datasets;
  const cases = reads.detail.data?.cases;
  const trials = reads.bench.data?.trials;
  return useMemo(
    () =>
      evalsListModel(
        { list, runs, datasets: datasets ?? [], cases: cases ?? [], trials: trials ?? [] },
        { get: (field) => field.read(new URLSearchParams(link)) },
      ),
    [cases, datasets, link, list, runs, trials],
  );
}

function openList(tab: EvalsTab, mode: EvalsResultsMode, datasetId: string): EvalsList {
  if (tab === 'results') return mode === 'live' ? 'live' : 'scorecards';
  return datasetId ? 'cases' : 'datasets';
}

/** Runs of the results lists. Finished trials are in the run history, which only a reader opens. */
function useEvalsRunHistory(wanted: boolean): boolean {
  useEffect(() => {
    if (wanted) void openNativeRunHistory();
  }, [wanted]);
  return useRunStore((state) => state.activeLoading || state.historyLoading);
}

async function refreshQueries(queries: readonly (ResourceQuery<unknown> | undefined)[]) {
  const cache = getResourceCache();
  await Promise.all(queries.map((query) => query && cache?.retry(query)));
}

export function useEvalsController() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const view = useViewState();
  const farm = useWorkspaceRenderAccess() === 'farm';
  const tab = evalsTab(view);
  const datasetId = view.get(EVAL_DATASET_VIEW.dataset);
  const compared = view.get(EVAL_BENCH_COMPARE);
  const reads = useEvalsReads(farm, tab, datasetId, compared.join('\n'));
  const mode = view.get(EVAL_DATASET_VIEW.mode);
  const list = openList(tab, mode, datasetId);
  const { rows, filters } = useEvalsList(list, view, reads);
  const results = farm && tab === 'results';
  const runsLoading = useEvalsRunHistory(results);
  const [refreshing, setRefreshing] = useState(false);
  const planState = view.get(EVAL_PLAN_STATE);
  const plan = useMemo(() => evalLinkedPlan(planState), [planState]);
  const { queries } = reads;
  const refresh = useCallback(() => {
    setRefreshing(true);
    void Promise.all([refreshQueries(queries), results && retryNativeRuns()]).finally(() =>
      setRefreshing(false),
    );
  }, [queries, results]);
  const segment: EvalsSegment = tab === 'results' ? 'results' : 'datasets';
  return {
    filters,
    state: {
      openList: list,
      bottomPadding: insets.bottom + spacing.xxxl,
      segment,
      mode,
      grouping: view.get(EVAL_LIVE_VIEW.group),
      datasetId,
      launching: tab === 'plan' && Boolean(datasetId),
      plan,
      // Without a dataset no launch sheet opens, so the page itself says why the plan did not.
      planProblems: tab === 'plan' && !datasetId ? linkedPlanProblem(plan) : [],
      planKey: `${datasetId}:${planState}`,
      compared,
      list: reads.list,
      detail: reads.detail,
      bench: reads.bench,
      comparison: reads.comparison,
      rows,
      runsLoading,
      refreshing,
    },
    actions: {
      setSegment: (next: EvalsSegment) => view.update((values) => openEvalsTab(values, next)),
      setMode: (mode: EvalsResultsMode) =>
        view.update((values) => openEvalsResults(values, mode), 'replace'),
      openDataset: (id: string) =>
        view.update((values) => {
          values.set(EVAL_BENCH_VIEW, 'datasets');
          values.set(EVAL_DATASET_VIEW.dataset, id);
          clearEvalListFilters(values);
        }),
      setGrouping: (grouping: EvalLiveGrouping) =>
        view.update((values) => setEvalGrouping(values, grouping), 'replace'),
      setGroupOpen: (id: string, open: boolean) =>
        view.update((values) => setEvalGroupOpen(values, id, open), 'replace'),
      setAllGroups: (state: 'open' | 'closed') =>
        view.update((values) => setAllEvalGroups(values, state), 'replace'),
      setSearch: (text: string) => view.set(EVAL_FILTER_VIEW.search, text, 'replace'),
      setFilter: ({ field }: EvalFilterGroup, value: string) => view.set(field, value, 'replace'),
      clearFilters: () =>
        view.update((values) => clearEvalFilterGroups(filters.groups, values), 'replace'),
      openLaunch: (id: string) => view.update((values) => openEvalDatasetLaunch(values, id)),
      closeLaunch: () => view.set(EVAL_BENCH_VIEW, 'datasets', 'replace'),
      showLive: () =>
        view.update((values) => {
          openEvalsTab(values, 'results');
          openEvalsResults(values, 'live');
        }),
      toggleCompared: (runId: string) =>
        view.set(EVAL_BENCH_COMPARE, toggleComparedTrial(compared, runId), 'replace'),
      openRun: (id: string) => router.push({ pathname: '/run/[id]', params: { id } }),
      openFamily: (id: string) => router.push({ pathname: '/family/[id]', params: { id } }),
      refresh,
    },
  };
}

export type EvalsScreenModel = ReturnType<typeof useEvalsController>;

/** The part of the screen model one section reads. */
export interface EvalsSectionModel<
  State extends keyof EvalsScreenModel['state'],
  Action extends keyof EvalsScreenModel['actions'],
> {
  state: Pick<EvalsScreenModel['state'], State>;
  filters: Pick<EvalsScreenModel['filters'], 'active'>;
  actions: Pick<EvalsScreenModel['actions'], Action>;
}
