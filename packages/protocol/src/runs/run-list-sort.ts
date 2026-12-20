import type { RunListRow } from './list-row.js';
import { sortRunList } from './run-list-filter.js';
import { resolveRunSlotId } from './slot-resolution.js';

/** The orders a run list screen and its link may name; `newest` is the order rows arrive in. */
export const RUN_LIST_VIEW_SORTS = [
  'newest',
  'oldest',
  'project',
  'project-desc',
  'flow',
  'flow-desc',
  'status',
  'status-desc',
  'ref',
  'ref-desc',
  'slot',
  'slot-desc',
  'runner',
  'runner-desc',
  'updated',
  'updated-desc',
  'duration',
  'grade',
] as const;
export type RunListViewSort = (typeof RUN_LIST_VIEW_SORTS)[number];

const TEXT_VALUES: Readonly<Record<string, (run: RunListRow) => string>> = {
  project: (run) => run.project,
  flow: (run) => run.flowType,
  status: (run) => run.status,
  ref: (run) => run.ticketOrPr,
  slot: (run) => resolveRunSlotId(run) ?? '',
  runner: (run) => `${run.metrics?.runner ?? ''} ${run.metrics?.model ?? ''}`.trim(),
  updated: (run) => run.updatedAt,
};
/** Equal rows of these orders list newest first; the others settle on the run id. */
const NEWEST_FIRST_TIES: ReadonlySet<string> = new Set(['project', 'flow', 'status']);

function compareNatural(left: string, right: string): number {
  return left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
}

/** Rows, given newest first, in the order `sort` names. Every app sorts its run list here. */
export function sortRunListView(
  runs: readonly RunListRow[],
  sort: RunListViewSort,
): readonly RunListRow[] {
  if (sort === 'newest') return runs;
  if (sort === 'oldest' || sort === 'duration' || sort === 'grade') return sortRunList(runs, sort);
  const descending = sort.endsWith('-desc');
  const key = descending ? sort.slice(0, -'-desc'.length) : sort;
  const textOf = TEXT_VALUES[key];
  if (!textOf) throw new Error(`Unknown run sort ${sort}`);
  return [...runs].sort((a, b) => {
    const order = compareNatural(textOf(a), textOf(b));
    if (order !== 0) return descending ? -order : order;
    return NEWEST_FIRST_TIES.has(key)
      ? b.createdAt.localeCompare(a.createdAt)
      : compareNatural(a.id, b.id);
  });
}
