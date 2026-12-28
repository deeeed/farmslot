// Search and filters of the Evals lists, shared so Command Center and Companion match one link alike.
import type { EvalBenchTrial } from '../contracts/eval-bench.js';
import type { EvalDatasetCase, EvalDatasetSummary } from '../contracts/eval-datasets.js';
import { resolveEvalHarnessIdentity } from '../contracts/harness-profile.js';
import { evalRunSearchTerms } from '../runs/eval-run-display.js';
import { evalReferenceView } from '../runs/eval-run-provenance.js';
import { evalRunDisplay, runDisplayTitle } from '../runs/run-title.js';
import {
  EVAL_BENCH_FILTERS,
  EVAL_FILTER_VIEW,
  type EvalBenchFilter,
} from '../surfaces/eval-view-state.js';
import type { ViewStateField, ViewStateValues } from '../surfaces/view-state.js';

import {
  EVAL_ARM_MODE_LABELS,
  type EvalLiveRun,
  evalRunArmMode,
  evalRunHarnessProfile,
  evalRunModel,
  evalRunOutcome,
  evalRunProfile,
} from './live-rollup.js';
import { evalCaseSplit } from './suite-launch.js';

type Values = Pick<ViewStateValues, 'get'>;

/** Every word of the search has to appear somewhere in the row. */
function matchesText(search: string, terms: readonly (string | number | null | undefined)[]) {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const text = terms
    .filter((term) => term != null)
    .join('\n')
    .toLowerCase();
  return words.every((word) => text.includes(word));
}

const allows = (selected: string, value: string | null) => !selected || selected === value;

/** Rows an older gateway sent, or nobody tagged, have none. */
type Tagged = { tags?: readonly string[] };
const tagsOf = ({ tags = [] }: Tagged) => tags;
const hasTag = (selected: string, row: Tagged) => !selected || tagsOf(row).includes(selected);
/** As the pills show them, so both `cart` and `#cart` find one. */
const tagTerms = (row: Tagged) => tagsOf(row).map((tag) => `#${tag}`);

const runHarness = (run: EvalLiveRun) =>
  evalRunHarnessProfile(run) || resolveEvalHarnessIdentity(run.metrics).id;
const trialHarness = ({ harnessProfile, runner, route }: EvalBenchTrial) =>
  resolveEvalHarnessIdentity({ harnessProfile, runner, route });

function runMatchesText(run: EvalLiveRun, search: string): boolean {
  const mode = evalRunArmMode(run);
  return matchesText(search, [
    runDisplayTitle(run).title,
    run.id,
    run.ticketOrPr,
    run.prNumber && `#${run.prNumber}`,
    run.project,
    evalRunProfile(run),
    run.status,
    run.variant,
    run.slotId,
    run.metrics.runner,
    evalRunHarnessProfile(run),
    evalRunModel(run),
    evalRunDisplay(run)?.sourceRepo,
    ...evalRunSearchTerms(run),
    mode && EVAL_ARM_MODE_LABELS[mode],
  ]);
}

export function filterEvalRuns<T extends EvalLiveRun>(runs: readonly T[], view: Values): T[] {
  const search = view.get(EVAL_FILTER_VIEW.search);
  const status = view.get(EVAL_FILTER_VIEW.status);
  const arm = view.get(EVAL_FILTER_VIEW.arm);
  const project = view.get(EVAL_FILTER_VIEW.project);
  const model = view.get(EVAL_FILTER_VIEW.model);
  return runs.filter(
    (run) =>
      allows(status, evalRunOutcome(run)) &&
      allows(arm, evalRunArmMode(run)) &&
      allows(project, run.project) &&
      allows(model, evalRunModel(run)) &&
      runMatchesText(run, search),
  );
}

/** Live trials under the scorecard filters. They record no area or size, so neither applies here. */
export function filterEvalScorecardRuns<T extends EvalLiveRun>(
  runs: readonly T[],
  view: Values,
): T[] {
  const search = view.get(EVAL_FILTER_VIEW.search);
  const arm = view.get(EVAL_FILTER_VIEW.arm);
  const problem = view.get(EVAL_BENCH_FILTERS.problem);
  const harness = view.get(EVAL_BENCH_FILTERS.harness);
  const model = view.get(EVAL_BENCH_FILTERS.model);
  return runs.filter(
    (run) =>
      allows(arm, evalRunArmMode(run)) &&
      allows(problem, evalRunProfile(run)) &&
      allows(harness, runHarness(run)) &&
      allows(model, evalRunModel(run)) &&
      runMatchesText(run, search),
  );
}

const BENCH_VALUES: Record<EvalBenchFilter, (trial: EvalBenchTrial) => string> = {
  problem: (trial) => trial.problemType,
  area: (trial) => trial.area,
  size: (trial) => trial.sizeClass,
  harness: (trial) => trialHarness(trial).id,
  model: (trial) => trial.modelId,
};
const BENCH_KEYS = ['problem', 'area', 'size', 'harness', 'model'] as const;

/** Imported records under the scorecard filters. They record no recipe arm. */
export function filterEvalBenchTrials(
  trials: readonly EvalBenchTrial[],
  view: Values,
): EvalBenchTrial[] {
  const search = view.get(EVAL_FILTER_VIEW.search);
  const selected = BENCH_KEYS.map((key) => [key, view.get(EVAL_BENCH_FILTERS[key])] as const);
  return trials.filter(
    (trial) =>
      selected.every(([key, value]) => allows(value, BENCH_VALUES[key](trial))) &&
      matchesText(search, [
        trial.item,
        trial.dataset,
        trial.runId,
        trial.model,
        ...BENCH_KEYS.map((key) => BENCH_VALUES[key](trial)),
        trialHarness(trial).label,
        trial.route,
        trial.effort,
        trial.checklist,
        trial.host,
        trial.verdict,
        `${trial.reference.repo}#${trial.reference.pr}`,
      ]),
  );
}

export function filterEvalDatasets(
  datasets: readonly EvalDatasetSummary[],
  view: Values,
): EvalDatasetSummary[] {
  const search = view.get(EVAL_FILTER_VIEW.search);
  const project = view.get(EVAL_FILTER_VIEW.project);
  const tag = view.get(EVAL_FILTER_VIEW.tag);
  return datasets.filter(
    (dataset) =>
      allows(project, dataset.project) &&
      hasTag(tag, dataset) &&
      matchesText(search, [
        dataset.label,
        dataset.datasetId,
        dataset.project,
        dataset.description,
        ...tagTerms(dataset),
      ]),
  );
}

export function filterEvalCases(
  cases: readonly EvalDatasetCase[],
  view: Values,
): EvalDatasetCase[] {
  const search = view.get(EVAL_FILTER_VIEW.search);
  const profile = view.get(EVAL_FILTER_VIEW.profile);
  const split = view.get(EVAL_FILTER_VIEW.split);
  const tag = view.get(EVAL_FILTER_VIEW.tag);
  return cases.filter((entry) => {
    const { label, title } = evalReferenceView(entry.source);
    return (
      allows(profile, entry.taskProfile) &&
      allows(split, evalCaseSplit(entry)) &&
      hasTag(tag, entry) &&
      matchesText(search, [
        entry.label,
        entry.caseId,
        entry.taskProfile,
        evalCaseSplit(entry),
        label,
        title,
        entry.problemStatement,
        ...tagTerms(entry),
      ])
    );
  });
}

export interface EvalFilterGroup {
  field: ViewStateField<string>;
  label: string;
  /** Without the "All" choice, which is the empty value. */
  options: { value: string; label: string }[];
}

const STATUS_GROUP: EvalFilterGroup = {
  field: EVAL_FILTER_VIEW.status,
  label: 'Status',
  options: [
    { value: 'active', label: 'Active' },
    { value: 'done', label: 'Done' },
    { value: 'failed', label: 'Failed' },
  ],
};
const ARM_GROUP: EvalFilterGroup = {
  field: EVAL_FILTER_VIEW.arm,
  label: 'Recipes',
  options: [
    { value: 'none', label: EVAL_ARM_MODE_LABELS.none },
    { value: 'with', label: EVAL_ARM_MODE_LABELS.with },
  ],
};

/** A choice between the values the rows hold; none when it could not narrow anything. */
function valueGroup(
  view: Values,
  field: ViewStateField<string>,
  label: string,
  values: readonly string[],
): EvalFilterGroup[] {
  const selected = view.get(field);
  const distinct = [...new Set([...values, selected])].filter(Boolean).sort();
  const canNarrow = distinct.length > 1 || (distinct.length === 1 && values.includes(''));
  return canNarrow || selected
    ? [{ field, label, options: distinct.map((value) => ({ value, label: value })) }]
    : [];
}

/** Every tag the rows hold. A single one still shows, because it names what a pill filters by. */
function tagGroup(view: Values, rows: readonly Tagged[]): EvalFilterGroup[] {
  const field = EVAL_FILTER_VIEW.tag;
  const tags = [...new Set([...rows.flatMap(tagsOf), view.get(field)])].filter(Boolean).sort();
  return tags.length
    ? [{ field, label: 'Tag', options: tags.map((value) => ({ value, label: `#${value}` })) }]
    : [];
}

export function evalLiveFilterGroups(runs: readonly EvalLiveRun[], view: Values) {
  return [
    STATUS_GROUP,
    ARM_GROUP,
    ...valueGroup(
      view,
      EVAL_FILTER_VIEW.project,
      'Project',
      runs.map((run) => run.project),
    ),
    ...valueGroup(view, EVAL_FILTER_VIEW.model, 'Model', runs.map(evalRunModel)),
  ];
}

export function evalDatasetFilterGroups(datasets: readonly EvalDatasetSummary[], view: Values) {
  return [
    ...valueGroup(
      view,
      EVAL_FILTER_VIEW.project,
      'Project',
      datasets.map((dataset) => dataset.project),
    ),
    ...tagGroup(view, datasets),
  ];
}

export function evalCaseFilterGroups(cases: readonly EvalDatasetCase[], view: Values) {
  return [
    ...valueGroup(
      view,
      EVAL_FILTER_VIEW.profile,
      'Profile',
      cases.map((entry) => entry.taskProfile),
    ),
    ...valueGroup(view, EVAL_FILTER_VIEW.split, 'Split', cases.map(evalCaseSplit)),
    ...tagGroup(view, cases),
  ];
}

export function evalScorecardFilterGroups(
  runs: readonly EvalLiveRun[],
  trials: readonly EvalBenchTrial[],
  view: Values,
) {
  const group = (key: EvalBenchFilter, label: string, live: string[] = []) =>
    valueGroup(view, EVAL_BENCH_FILTERS[key], label, [...trials.map(BENCH_VALUES[key]), ...live]);
  return [
    ...(runs.length || view.get(EVAL_FILTER_VIEW.arm)
      ? [{ ...ARM_GROUP, label: 'Recipes (live)' }]
      : []),
    ...group('problem', 'Problem type', runs.map(evalRunProfile)),
    ...group('area', 'Area (archive)'),
    ...group('size', 'Size (archive)'),
    ...group('harness', 'Harness', runs.map(runHarness)),
    ...group('model', 'Model ID', runs.map(evalRunModel)),
  ];
}

/** How many of the listed filters narrow the rows, the search left out. */
export function evalActiveFilterCount(groups: readonly EvalFilterGroup[], view: Values): number {
  return groups.filter(({ field }) => view.get(field)).length;
}

/** Clears the search and the filters a list shows, and nothing else in the link. */
export function clearEvalFilterGroups(
  groups: readonly EvalFilterGroup[],
  values: Pick<ViewStateValues, 'set'>,
): void {
  values.set(EVAL_FILTER_VIEW.search, '');
  for (const { field } of groups) values.set(field, '');
}
