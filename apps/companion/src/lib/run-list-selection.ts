import {
  type FlowType,
  partitionSupersededPrepareRuns,
  type RunListLaneFilter,
  type RunListQuery,
  type RunListRow,
  type RunListViewSort,
  type RunStatus,
  selectRunList,
  shouldBypassSupersededPrepareCollapse,
  sortRunListView,
} from '@farmslot/protocol';

export interface CompanionRunListQuery extends Omit<RunListQuery, 'flow' | 'lane' | 'status'> {
  flow: FlowType | '';
  lane: RunListLaneFilter | '';
  status?: RunStatus | '';
  family?: string;
  sort: RunListViewSort;
  /** Keep superseded failed `prepare` rows visible when a downstream search filter applies. */
  includeSupersededPrepare?: boolean;
}

/**
 * The Runs tab list: the shared run-list selection in this screen's sort order. Every lane sorts
 * together, as in Command Center, so a recent eval run lists above an older product run.
 */
export function selectCompanionRunList(
  runs: readonly RunListRow[],
  query: CompanionRunListQuery,
): readonly RunListRow[] {
  // As in Command Center, the outcome filters every scope but Active.
  const status = (query.scope !== 'active' && query.status) || undefined;
  const { family } = query;
  const selected = selectRunList(family ? runs.filter((run) => run.familyId === family) : runs, {
    ...query,
    flow: query.flow || undefined,
    lane: query.lane || undefined,
    status,
  });
  const bypassCollapse = shouldBypassSupersededPrepareCollapse({
    status,
    search: query.search,
    includeSupersededPrepare: query.includeSupersededPrepare,
  });
  return sortRunListView(
    bypassCollapse ? selected : partitionSupersededPrepareRuns(selected).visible,
    query.sort,
  );
}
