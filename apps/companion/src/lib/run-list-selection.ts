import {
  type FlowType,
  partitionSupersededPrepareRuns,
  type RunListLaneFilter,
  type RunListQuery,
  type RunListRow,
  type RunStatus,
  selectRunList,
  shouldBypassSupersededPrepareCollapse,
} from '@farmslot/protocol';

export interface CompanionRunListQuery extends Omit<RunListQuery, 'flow' | 'lane' | 'status'> {
  flow: FlowType | '';
  lane: RunListLaneFilter | '';
  status?: RunStatus | '';
  family?: string;
  sort: 'newest' | 'oldest' | 'duration';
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
): RunListRow[] {
  const status = query.status || undefined;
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
  const result = bypassCollapse ? selected : partitionSupersededPrepareRuns(selected).visible;
  if (query.sort === 'oldest') {
    result.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
  } else if (query.sort === 'duration') {
    result.sort((a, b) => (b.metrics?.durationMs ?? 0) - (a.metrics?.durationMs ?? 0));
  }
  return result;
}
