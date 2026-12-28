// Date order of the Evals lists, shared so Command Center and Companion read one link alike.
import type { EvalBenchTrial } from '../contracts/eval-bench.js';
import type { EvalDatasetCase, EvalDatasetSummary } from '../contracts/eval-datasets.js';
import type { EvalSort } from '../surfaces/eval-view-state.js';

type DateText = string | null | undefined;

/** The first of these that is a date, in milliseconds. */
function firstDate(...values: DateText[]): number | null {
  for (const value of values) {
    const time = value ? Date.parse(value) : NaN;
    if (Number.isFinite(time)) return time;
  }
  return null;
}

const compareIds = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1);

/** Rows of one date go by id, or as given without one; undated rows come last either way, as given. */
function sortByDate<T>(
  rows: readonly T[],
  sort: EvalSort,
  dateOf: (row: T) => number | null,
  idOf?: (row: T) => string,
): T[] {
  const direction = sort === 'oldest' ? 1 : -1;
  return rows
    .map((row) => ({ row, date: dateOf(row) }))
    .sort((a, b) => {
      if (a.date === null || b.date === null)
        return Number(a.date === null) - Number(b.date === null);
      const byDate = (a.date - b.date) * direction;
      return byDate || (idOf ? compareIds(idOf(a.row), idOf(b.row)) : 0);
    })
    .map(({ row }) => row);
}

export interface EvalDatedRun {
  id?: string;
  createdAt: string;
  completedAt?: string | null;
}

export const evalRunDate = (run: EvalDatedRun) => firstDate(run.createdAt, run.completedAt);

export const sortEvalRuns = <T extends EvalDatedRun>(runs: readonly T[], sort: EvalSort): T[] =>
  sortByDate(runs, sort, evalRunDate, ({ id }) => id ?? '');

export const sortEvalDatasets = (
  datasets: readonly EvalDatasetSummary[],
  sort: EvalSort,
): EvalDatasetSummary[] =>
  sortByDate(
    datasets,
    sort,
    ({ updatedAt, createdAt }) => firstDate(updatedAt, createdAt),
    ({ datasetId }) => datasetId,
  );

/** Cases saved together share a date and keep the order their author gave them. */
export const sortEvalCases = (
  cases: readonly EvalDatasetCase[],
  sort: EvalSort,
): EvalDatasetCase[] =>
  sortByDate(cases, sort, ({ updatedAt, metadata, createdAt }) => {
    const merged = metadata?.mergedAt;
    return firstDate(updatedAt, typeof merged === 'string' ? merged : null, createdAt);
  });

/**
 * Archived trials by the date of their run. Archive records hold no date of their own, so a trial
 * whose run this gateway does not list is undated.
 */
export function sortEvalBenchTrials(
  trials: readonly EvalBenchTrial[],
  runs: readonly (EvalDatedRun & { id: string })[],
  sort: EvalSort,
): { trials: EvalBenchTrial[]; undated: number } {
  const dates = new Map(runs.map((run) => [run.id, evalRunDate(run)]));
  const dateOf = ({ runId }: EvalBenchTrial) => dates.get(runId) ?? null;
  return {
    trials: sortByDate(trials, sort, dateOf, ({ runId }) => runId),
    undated: trials.filter((trial) => dateOf(trial) === null).length,
  };
}
