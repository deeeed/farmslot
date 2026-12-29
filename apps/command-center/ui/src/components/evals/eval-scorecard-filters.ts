// Which filters of Scorecards narrow the live trials too, and which only the imported archive.
import {
  EVAL_BENCH_FILTERS,
  type EvalBenchTrial,
  type EvalFilterGroup,
  type EvalLiveRun,
  evalScorecardFilterGroups,
  type ViewStateContext,
} from '@farmslot/protocol';

const ARCHIVE_ONLY: ReadonlySet<string> = new Set([
  EVAL_BENCH_FILTERS.area.key,
  EVAL_BENCH_FILTERS.size.key,
]);

/**
 * `shared` stands above both lists and `archive` above the archive's own. Without archived trials a
 * choice left in the link has no such place, so it stays above, where it can be cleared.
 */
export function evalScorecardFilters(
  runs: readonly EvalLiveRun[],
  trials: readonly EvalBenchTrial[],
  view: Pick<ViewStateContext, 'get'>,
): { shared: EvalFilterGroup[]; archive: EvalFilterGroup[] } {
  const groups = evalScorecardFilterGroups(runs, trials, view).map((group) =>
    // Live trials record a task profile; only the archive calls it a problem type.
    !trials.length && group.field.key === EVAL_BENCH_FILTERS.problem.key
      ? { ...group, label: 'Profile' }
      : group,
  );
  const archive = trials.length ? groups.filter(({ field }) => ARCHIVE_ONLY.has(field.key)) : [];
  return {
    shared: groups.filter((group) => !archive.includes(group)),
    archive: archive.map((group) => ({ ...group, label: group.label.replace(' (archive)', '') })),
  };
}
