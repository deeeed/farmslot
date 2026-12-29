import {
  viewChoiceField,
  viewListField,
  type ViewStateContext,
  type ViewStateField,
  type ViewStateValues,
  viewTextField,
} from './view-state.js';

export const EVAL_BENCH_VIEW = viewChoiceField('view', 'results', ['results', 'plan', 'datasets']);
export const EVAL_BENCH_GROUP_MODES = ['harness-model', 'model'] as const;
export type EvalBenchGroupMode = (typeof EVAL_BENCH_GROUP_MODES)[number];
export const EVAL_BENCH_GROUP_BY = viewChoiceField(
  'groupBy',
  'harness-model',
  EVAL_BENCH_GROUP_MODES,
);
export const EVAL_PACKAGE_HARNESS = viewTextField('pkgHarness');
export const EVAL_PACKAGE_GROUP = viewChoiceField(
  'pkgGroup',
  'harness-model',
  EVAL_BENCH_GROUP_MODES,
);
export const EVAL_BENCH_FILTERS = {
  problem: viewTextField('problem'),
  area: viewTextField('area'),
  size: viewTextField('size'),
  harness: viewTextField('harness'),
  model: viewTextField('model'),
};
export type EvalBenchFilter = keyof typeof EVAL_BENCH_FILTERS;

export const EVAL_BENCH_TABS = [
  'scorecard',
  'patches',
  'evidence',
  'files',
  'findings',
  'drift',
] as const;
export type EvalBenchTab = (typeof EVAL_BENCH_TABS)[number];
/** The compared trials: archived ones, or live ones under `evalMode=live`. */
export const EVAL_BENCH_COMPARE = viewListField('compare', [], 'csv');
const BENCH_TAB = viewChoiceField('tab', 'scorecard', EVAL_BENCH_TABS);
export const EVAL_BENCH_TAB: ViewStateField<EvalBenchTab> = {
  ...BENCH_TAB,
  // Links from before the Evidence tab name its acceptance half.
  read: (params) =>
    params.get(BENCH_TAB.key) === 'acceptance' ? 'evidence' : BENCH_TAB.read(params),
};
export const EVAL_BENCH_FILE = viewTextField('file');
export const EVAL_COMPARE_DIFF_STYLE = viewChoiceField('evalDiff', 'unified', ['unified', 'split']);
/** Live trials ticked for a comparison that is not open yet. */
export const EVAL_COMPARE_PICKS = viewListField('evalPick', [], 'csv');
export const EVAL_COMPARE_LIVE_MAX = 3;

/**
 * The live scorecard open beside Scorecards, by its rollup key, and the live trials compared from
 * it. `compare` stays the archive's there, so an app that only knows the archive reads it alike.
 */
export const EVAL_SCORECARD_VIEW = {
  arm: viewTextField('evalScorecard'),
  compare: viewListField('evalScorecardCompare', [], 'csv'),
};

export const EVAL_CASE_SORTS = ['trials', 'newest', 'name'] as const;
export type EvalCaseSort = (typeof EVAL_CASE_SORTS)[number];

export const EVAL_DATASET_VIEW = {
  /** Lists the datasets, or every case of them once. */
  list: viewChoiceField('evalList', 'datasets', ['datasets', 'cases']),
  /** Order of the cases list, which can also go by trials or name. */
  caseSort: viewChoiceField('evalCaseSort', 'trials', EVAL_CASE_SORTS),
  /** Leaves datasets without live trials, and replaced versions, out of the list. */
  hide: viewChoiceField('evalHide', 'none', ['none', 'stale']),
  dataset: viewTextField('dataset'),
  caseId: viewTextField('evalCase'),
  baseline: viewTextField('evalBase'),
  mode: viewChoiceField('evalMode', 'eval', ['eval', 'live']),
  lens: viewChoiceField('evalLens', 'outcome', ['outcome', 'efficiency', 'friction', 'media']),
  axis: viewChoiceField('evalAxis', 'wave', ['wave', 'model', 'harness', 'host']),
  rows: viewChoiceField('evalRows', 'all', ['all', 'misses']),
  hold: viewTextField('evalHold'),
  strict: viewChoiceField('evalStrict', 'all', ['all', 'unnudged']),
  host: viewTextField('evalHost'),
};

/** Search and filters of the Evals lists; an empty value means every row. */
export const EVAL_FILTER_VIEW = {
  search: viewTextField('q'),
  status: viewChoiceField('evalStatus', '', ['', 'active', 'done', 'failed']),
  arm: viewChoiceField('evalArm', '', ['', 'none', 'with']),
  project: viewTextField('evalProject'),
  model: viewTextField('evalModel'),
  profile: viewTextField('evalProfile'),
  split: viewTextField('evalSplit'),
  /** A tag of the open list's rows: datasets, or the cases of the open dataset. */
  tag: viewTextField('evalTag'),
  /** Whether a dataset, or a case, has live trials. */
  coverage: viewChoiceField('evalCoverage', '', ['', 'with', 'none']),
  /** The dataset a case of the cases list has to be in. */
  dataset: viewTextField('evalInDataset'),
};

export const EVAL_SORTS = ['newest', 'oldest'] as const;
export type EvalSort = (typeof EVAL_SORTS)[number];
/** Date order of every Evals list. It is no filter, so clearing those leaves it alone. */
export const EVAL_SORT = viewChoiceField('evalSort', 'newest', EVAL_SORTS);

export const EVAL_LIVE_GROUPINGS = ['case', 'batch'] as const;
export type EvalLiveGrouping = (typeof EVAL_LIVE_GROUPINGS)[number];
export const EVAL_LIVE_GROUPING_LABELS: Record<EvalLiveGrouping, string> = {
  case: 'By case',
  batch: 'By batch',
};
/** How the live trials are put together, and which of the groups are folded. */
export const EVAL_LIVE_VIEW = {
  group: viewChoiceField('evalGroup', 'case', EVAL_LIVE_GROUPINGS),
  /** Whether a group is open unless `flipped` names it. */
  groups: viewChoiceField('evalGroups', 'open', ['open', 'closed']),
  flipped: viewListField('evalFlip', [], 'csv'),
};

export function evalGroupIsOpen(view: Pick<ViewStateValues, 'get'>, id: string): boolean {
  const open = view.get(EVAL_LIVE_VIEW.groups) === 'open';
  return view.get(EVAL_LIVE_VIEW.flipped).includes(id) ? !open : open;
}

export function setEvalGroupOpen(values: ViewStateValues, id: string, open: boolean): void {
  if (evalGroupIsOpen(values, id) === open) return;
  const flipped = values.get(EVAL_LIVE_VIEW.flipped);
  values.set(
    EVAL_LIVE_VIEW.flipped,
    flipped.includes(id) ? flipped.filter((other) => other !== id) : [...flipped, id],
  );
}

export function setAllEvalGroups(values: ViewStateValues, state: 'open' | 'closed'): void {
  values.set(EVAL_LIVE_VIEW.groups, state);
  values.set(EVAL_LIVE_VIEW.flipped, []);
}

/** The folded groups are those of one grouping, so changing it opens the new ones. */
export function setEvalGrouping(values: ViewStateValues, grouping: EvalLiveGrouping): void {
  values.set(EVAL_LIVE_VIEW.group, grouping);
  setAllEvalGroups(values, 'open');
}

/** Drops the search and filters of the list being left, so the next one opens whole. */
export function clearEvalListFilters(values: Pick<ViewStateValues, 'set'>): void {
  for (const field of Object.values(EVAL_FILTER_VIEW)) values.set(field, '');
}

export const EVAL_LAUNCH_STEPS = ['cases', 'arms', 'launch'] as const;
export type EvalLaunchStep = (typeof EVAL_LAUNCH_STEPS)[number];
/** Worker fix rounds a suite can opt in to, as choices; `eval.trial.start` takes the number. */
export const EVAL_REVIEW_RETRY_CHOICES = ['0', '1', '2', '3', '4', '5'] as const;
export type EvalReviewRetryChoice = (typeof EVAL_REVIEW_RETRY_CHOICES)[number];
export const EVAL_LAUNCH_VIEW = {
  step: viewChoiceField('evalStep', 'cases', EVAL_LAUNCH_STEPS),
  retries: viewChoiceField('evalRetries', '0', EVAL_REVIEW_RETRY_CHOICES),
  /** `off` launches every trial without its LLM judge, and so without fix rounds. */
  judge: viewChoiceField('evalJudge', 'on', ['on', 'off']),
};

export type EvalsTab = ReturnType<typeof EVAL_BENCH_VIEW.read>;

/** The tab a link opens. The live matrix once lived under `view=datasets`, and old links still say so. */
export function evalsTab(view: Pick<ViewStateContext, 'get'>): EvalsTab {
  const tab = view.get(EVAL_BENCH_VIEW);
  return tab === 'datasets' && view.get(EVAL_DATASET_VIEW.mode) === 'live' ? 'results' : tab;
}

/** Ends a trial comparison and drops the trials picked for the next one. */
export function clearEvalComparison(values: Pick<ViewStateValues, 'set'>): void {
  values.set(EVAL_BENCH_COMPARE, []);
  values.set(EVAL_SCORECARD_VIEW.compare, []);
  values.set(EVAL_COMPARE_PICKS, []);
  values.set(EVAL_BENCH_TAB, 'scorecard');
  values.set(EVAL_BENCH_FILE, '');
}

/** Opens a tab, ending a trial comparison and dropping the old live marker from Datasets. */
export function openEvalsTab(values: ViewStateValues, tab: EvalsTab): void {
  values.set(EVAL_BENCH_VIEW, tab);
  values.set(EVAL_SCORECARD_VIEW.arm, '');
  clearEvalComparison(values);
  clearEvalListFilters(values);
  if (tab === 'datasets') values.set(EVAL_DATASET_VIEW.mode, 'eval');
}

/** Shows one half of the results. An old live link names another tab, so the tab is set as well. */
export function openEvalsResults(
  values: ViewStateValues,
  mode: ReturnType<typeof EVAL_DATASET_VIEW.mode.read>,
): void {
  values.set(EVAL_BENCH_VIEW, 'results');
  values.set(EVAL_DATASET_VIEW.mode, mode);
  values.set(EVAL_SCORECARD_VIEW.arm, '');
  // The archive and the live matrix name different trials.
  clearEvalComparison(values);
}

/** Opens the compare workbench on live trials of one case. */
export function openEvalLiveComparison(values: ViewStateValues, runIds: readonly string[]): void {
  openEvalsResults(values, 'live');
  values.set(EVAL_BENCH_COMPARE, runIds.slice(0, EVAL_COMPARE_LIVE_MAX));
}

/** Fix rounds follow a judge's findings, so a suite without a judge has none. */
export function setEvalJudge(values: Pick<ViewStateValues, 'set'>, judge: 'on' | 'off'): void {
  values.set(EVAL_LAUNCH_VIEW.judge, judge);
  if (judge === 'off') values.set(EVAL_LAUNCH_VIEW.retries, '0');
}

/** How a link's suite is judged; an edited link cannot ask for fix rounds without a judge. */
export function evalLaunchReview(view: Pick<ViewStateValues, 'get'>): {
  review?: false;
  reviewMaxRetries: number;
} {
  return view.get(EVAL_LAUNCH_VIEW.judge) === 'off'
    ? { review: false, reviewMaxRetries: 0 }
    : { reviewMaxRetries: Number(view.get(EVAL_LAUNCH_VIEW.retries)) };
}

/** The plan Command Center keeps in its link: picked cases, own cases and arms. */
export const EVAL_PLAN_STATE = viewTextField('state');

/** Opens the launch flow for every case of a stored dataset, leaving an earlier plan behind. */
export function openEvalDatasetLaunch(values: ViewStateValues, datasetId: string): void {
  values.set(EVAL_PLAN_STATE, '');
  openEvalsTab(values, 'plan');
  values.set(EVAL_DATASET_VIEW.dataset, datasetId);
  values.set(EVAL_LAUNCH_VIEW.step, 'cases');
}
