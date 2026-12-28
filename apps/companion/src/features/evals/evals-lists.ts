import {
  EVAL_FILTER_VIEW,
  EVAL_SORT,
  evalActiveFilterCount,
  type EvalBenchTrial,
  evalCaseFilterGroups,
  type EvalDatasetCase,
  evalDatasetFilterGroups,
  type EvalDatasetSummary,
  type EvalFilterGroup,
  evalLiveFilterGroups,
  evalLiveRollups,
  evalRunGroups,
  evalScorecardFilterGroups,
  filterEvalBenchTrials,
  filterEvalCases,
  filterEvalDatasets,
  filterEvalRuns,
  filterEvalScorecardRuns,
  isEvalTrialRun,
  type RunListRow,
  sortEvalBenchTrials,
  sortEvalCases,
  sortEvalDatasets,
  type ViewStateValues,
} from '@farmslot/protocol';

export type EvalsList = 'live' | 'scorecards' | 'datasets' | 'cases';

export interface EvalsListSource {
  list: EvalsList;
  runs: readonly RunListRow[];
  datasets: readonly EvalDatasetSummary[];
  cases: readonly EvalDatasetCase[];
  trials: readonly EvalBenchTrial[];
}

const PLACEHOLDERS: Record<EvalsList, string> = {
  live: 'Search trials, PRs, tickets, models…',
  scorecards: 'Search scorecards and trials…',
  datasets: 'Search datasets…',
  cases: 'Search cases…',
};

type Values = Pick<ViewStateValues, 'get'>;

/** The rows of the open list under its filters. Only that list is computed. */
function listRows({ list, runs, datasets, cases, trials }: EvalsListSource, view: Values) {
  const sort = view.get(EVAL_SORT);
  const rows = {
    groups: evalRunGroups<RunListRow>([]),
    datasets: [...datasets],
    cases: [...cases],
    trials: [...trials],
    rollups: evalLiveRollups([]),
    filterGroups: Array<EvalFilterGroup>(),
    shown: 0,
    total: 0,
    noun: 'trials',
  };
  if (list === 'live') {
    const listed = evalRunGroups(runs).flatMap((group) => group.runs);
    const matching = filterEvalRuns(listed, view);
    rows.groups = evalRunGroups(matching, sort);
    rows.filterGroups = evalLiveFilterGroups(listed, view);
    return { ...rows, shown: matching.length, total: listed.length };
  }
  if (list === 'scorecards') {
    const live = runs.filter(isEvalTrialRun);
    const matching = filterEvalScorecardRuns(live, view);
    rows.rollups = evalLiveRollups(matching);
    rows.trials = sortEvalBenchTrials(filterEvalBenchTrials(trials, view), runs, sort).trials;
    rows.filterGroups = evalScorecardFilterGroups(live, trials, view);
    return {
      ...rows,
      shown: matching.length + rows.trials.length,
      total: live.length + trials.length,
    };
  }
  if (list === 'datasets') {
    rows.datasets = sortEvalDatasets(filterEvalDatasets(datasets, view), sort);
    rows.filterGroups = evalDatasetFilterGroups(datasets, view);
    return { ...rows, shown: rows.datasets.length, total: datasets.length, noun: 'datasets' };
  }
  rows.cases = sortEvalCases(filterEvalCases(cases, view), sort);
  rows.filterGroups = evalCaseFilterGroups(cases, view);
  return { ...rows, shown: rows.cases.length, total: cases.length, noun: 'cases' };
}

export function evalsListModel(source: EvalsListSource, view: Values) {
  const { filterGroups, ...rows } = listRows(source, view);
  const search = view.get(EVAL_FILTER_VIEW.search);
  const count = evalActiveFilterCount(filterGroups, view);
  return {
    rows,
    filters: {
      search,
      placeholder: PLACEHOLDERS[source.list],
      groups: filterGroups,
      count,
      active: count > 0 || search.trim() !== '',
      value: (group: EvalFilterGroup) => view.get(group.field),
    },
  };
}
