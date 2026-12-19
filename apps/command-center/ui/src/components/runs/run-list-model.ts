import {
  deriveRunLifecycleView,
  type FlowType,
  partitionSupersededPrepareRuns,
  type Run,
  type RunFamilyGroup,
  runFamilyKey,
  type RunListDecision,
  type RunListProjection,
  type RunListQuery,
  type RunListResult,
  type RunListRow,
  type RunStatus,
  shouldBypassSupersededPrepareCollapse,
} from '@farmslot/protocol';
import {
  isArchivableRun,
  isSettledBlockedRun,
  normalizeRunTags,
  runSlotQueueWait,
  selectRunList,
  slotQueueWaitLabel,
  TERMINAL_RUN_STATUSES,
} from '@farmslot/protocol';
import type { ResourceQueryState } from '@farmslot/protocol/client-cache';

import type { GlobalFilters } from '../../state.js';
import { colors } from '../../styles/theme-tokens.js';
import { compareInventoryValues, sortInventoryRows } from '../shared/work-inventory-table-model.js';

import { type RunInventorySortKey, runInventorySortValue } from './run-list-inventory.js';
import type { RunLaneFilter, SortOption, StatusFilter, TabFilter } from './run-list-state.js';
import { familyLearningTimeAgo } from './run-time-ago.js';
import { formatElapsed } from './run-utils.js';

export { isArchivableRun };

export const TERMINAL_STATUSES = new Set<RunStatus>(TERMINAL_RUN_STATUSES);

/** Flag a run after this much idle time outside an operator wait. */
export const RUN_STALE_AFTER_MS = 20 * 60_000;

export interface RunProgressSummary {
  /** Latest real progress: a step, a decision, a run start or CI-watch progress. */
  lastProgressAt: string;
  lastProgressAgo: string;
  kind: 'gate' | 'stale' | 'step' | 'none';
  /** What the run waits on or does now; empty for `none`. */
  text: string;
}

type ProgressRun = Pick<
  Run,
  | 'status'
  | 'statusChangedAt'
  | 'createdAt'
  | 'startedAt'
  | 'steps'
  | 'ciWatchState'
  | 'monitorState'
  | 'waitingForOperator'
> & {
  decisions: ReadonlyArray<RunListDecision>;
};

// When a held step stopped for the operator: its duration is stamped at the hold.
function heldAtMs(step: Run['steps'][number]): number {
  return step.startedAt && step.durationMs !== undefined
    ? Date.parse(step.startedAt) + step.durationMs
    : NaN;
}

// `updatedAt` moves on every write (tags, metrics, agent contexts), so it is not
// progress. Recovery can rewrite a running step's start, even on rows without
// a status transition. Count the recorded step progress or a durable boundary.
function lastProgressMs(run: ProgressRun): number {
  const stamps = [
    run.createdAt,
    run.startedAt,
    run.statusChangedAt,
    run.ciWatchState?.lastProgressAt,
    // Structured runner activity while the worker is monitored.
    run.monitorState?.lastStructuredProgressAt,
    ...run.steps.flatMap((step) => [
      step.lastProgressAt,
      step.status !== 'running' ? step.startedAt : undefined,
      step.completedAt,
    ]),
    ...run.decisions.flatMap((decision) => [decision.createdAt, decision.resolvedAt]),
  ].map((stamp) => (stamp ? Date.parse(stamp) : NaN));
  const held = run.steps.filter((step) => step.outputs?.awaitingOperator === true).map(heldAtMs);
  return Math.max(...[...stamps, ...held].filter(Number.isFinite));
}

/** A blocked run can still be stale after its worker has stopped. */
export function showsRunProgress(run: Pick<Run, 'status'>): boolean {
  return !TERMINAL_STATUSES.has(run.status);
}

function pendingDecisionText({ title, actions }: ProgressRun['decisions'][number]): string {
  const action = actions.find((item) => item.style === 'primary') ?? actions[0];
  return action ? `${title} → ${action.label}` : title;
}

/** Whether an active run is moving, waiting on the operator, or stale. */
export function runProgressSummary(
  run: ProgressRun,
  nowMs = Date.now(),
): RunProgressSummary | null {
  if (!showsRunProgress(run)) return null;
  const step = run.steps.find((item) => item.status === 'running');
  // A blocked run may have stopped at monitor after recording a worker finish.
  const signalStep =
    step ??
    (run.status === 'blocked'
      ? run.steps.filter((item) => item.status === 'done' || item.status === 'failed').at(-1)
      : undefined);
  const signal = signalStep?.name === 'monitor' ? signalStep.outputs?.workerSignal : undefined;
  const workerFinished =
    signal &&
    typeof signal === 'object' &&
    'status' in signal &&
    (signal.status === 'complete' || signal.status === 'done');
  const finishCue = step ? 'Worker finished; monitor has not advanced' : 'Worker finished';
  const lastMs = lastProgressMs(run);
  // Every run has createdAt; a record without one valid timestamp has no clock to show.
  if (!Number.isFinite(lastMs)) return null;
  const lastProgressAt = new Date(lastMs).toISOString();
  const lastProgressAgo = familyLearningTimeAgo(lastProgressAt, nowMs);
  const summary = (kind: RunProgressSummary['kind'], text: string) => ({
    lastProgressAt,
    lastProgressAgo,
    kind,
    text,
  });
  const queue = runSlotQueueWait(run);
  // A queued run moves when a slot frees, so it is neither a gate nor stale.
  if (queue) return summary('step', slotQueueWaitLabel(queue));
  const pending = run.decisions.find((decision) => !decision.resolvedAt);
  // A blocked run's reason heads its detail; the list names what the run waits on.
  const activity = run.status === 'blocked' ? undefined : deriveRunLifecycleView(run).activityLabel;
  if ((run.waitingForOperator || run.status === 'needs-decision') && activity)
    return summary('gate', activity);
  if (pending) return summary('gate', pendingDecisionText(pending));
  // A finished interactive worker, or a pause, waits on the operator without a decision.
  if (step?.outputs?.awaitingOperator === true)
    return summary('gate', step.detail ?? 'Waiting for operator action');
  if (run.status === 'paused') return summary('gate', 'Paused');
  if (run.status === 'human-gating' || run.status === 'needs-decision')
    return summary('gate', activity ?? 'Waiting for a decision');
  // Blocked with nothing running or pending but not settled: an uncertain prompt
  // delivery or worker operation is held for the operator to reconcile.
  if (run.status === 'blocked' && !step && !isSettledBlockedRun(run)) {
    const held = run.steps.find((item) => item.status === 'failed');
    return summary('gate', held?.detail ?? 'Waiting for the operator to reconcile the worker');
  }
  if (nowMs - lastMs > RUN_STALE_AFTER_MS) {
    const elapsed = formatElapsed(lastProgressAt, nowMs);
    return summary(
      'stale',
      `Stale · no progress for ${elapsed}${workerFinished ? ` · ${finishCue}` : ''}`,
    );
  }
  if (isSettledBlockedRun(run)) return null;
  if (activity) return summary('step', activity);
  if (workerFinished) return summary('step', finishCue);
  return step
    ? summary('step', step.detail ? `${step.name}: ${step.detail}` : step.name)
    : summary('none', '');
}

export function runGradeColor(semantic: string): string {
  switch (semantic) {
    case 'good':
      return colors.statusOk;
    case 'ok':
      return colors.statusWarn;
    case 'bad':
      return colors.statusFail;
    default:
      return colors.textMuted;
  }
}

export interface FilterRunListInput {
  familyFilter: string;
  familyRuns: readonly RunListRow[] | null;
  tagFilter: string;
  tagRuns: readonly RunListRow[] | null;
  runs: readonly RunListRow[];
  globalFilters: GlobalFilters;
  /** Fleet slot to machine, for the machine filter. */
  slotMachines: ReadonlyMap<string, string>;
  tab: TabFilter;
  statusFilter: StatusFilter;
  flowFilter: FlowType | '';
  laneFilter: RunLaneFilter;
  searchQuery: string;
  sortBy: SortOption;
  manageMode?: boolean;
  selectedRunId?: string;
}

/** The filters a run list applies, apart from the rows it filters and their order. */
export type RunListFilters = Omit<
  FilterRunListInput,
  'runs' | 'familyRuns' | 'tagRuns' | 'sortBy' | 'manageMode' | 'selectedRunId'
>;

function runListQuery(input: RunListFilters): RunListQuery {
  return {
    scope: input.tab,
    projects: input.globalFilters.projects,
    machines: input.globalFilters.machines,
    slotMachines: input.slotMachines,
    status: input.tab === 'active' || input.statusFilter === 'all' ? undefined : input.statusFilter,
    flow: input.flowFilter || undefined,
    lane: input.laneFilter || undefined,
    tag: input.tagFilter,
    search: input.searchQuery,
  };
}

/**
 * Version lists: the collection's size and the filters' matches, counted from every live run's
 * projection, so the counts stay whole while a view holds fewer rows than it lists.
 */
export function countRunListProjections(
  projections: readonly RunListProjection[],
  input: RunListFilters,
): { total: number; filtered: number } {
  const matching = selectRunList(projections, runListQuery(input));
  return {
    total: projections.length,
    filtered: input.familyFilter
      ? matching.filter((run) => run.familyId === input.familyFilter).length
      : matching.length,
  };
}

/**
 * The `Showing X of Y` counts. Failed prepares still folded behind a newer retry are in neither
 * number; a family whose failures are unfolded, like Manage mode, counts them again.
 */
export function shownRunCounts(
  projections: readonly RunListProjection[] | undefined,
  input: FilterRunListInput,
  view: FilteredRunListView,
  unfoldedFamilies: ReadonlySet<string> = new Set(),
): { total: number; filtered: number } {
  const folded = new Set<string>();
  let unfolded = 0;
  for (const [family, collapsed] of view.collapsedByFamily) {
    if (unfoldedFamilies.has(family)) unfolded += collapsed.length;
    else for (const run of collapsed) folded.add(run.id);
  }
  const listed = (run: { id: string }) => !folded.has(run.id);
  // With version lists, every live run's projection counts, even while some rows are not held.
  return projections
    ? countRunListProjections(projections.filter(listed), input)
    : { total: input.runs.filter(listed).length, filtered: view.visible.length + unfolded };
}

/** The run list's observation, on its host for proofs and the reconnect baseline to read. */
export function runListObservationAttributes(observation: ResourceQueryState<RunListResult>): {
  'data-runs-status': string;
  'data-runs-observed-at': string;
} {
  return {
    'data-runs-status': observation.status,
    'data-runs-observed-at': String(observation.observedAt ?? ''),
  };
}

export interface FilteredRunListView {
  visible: readonly RunListRow[];
  collapsedByFamily: Map<string, RunListRow[]>;
}

function uncollapseSelectedRun(
  sorted: readonly RunListRow[],
  partitioned: FilteredRunListView,
  selectedRunId: string | undefined,
): FilteredRunListView {
  const targetId = selectedRunId?.trim();
  if (!targetId) return partitioned;
  let found = false;
  for (const [key, collapsed] of partitioned.collapsedByFamily) {
    if (!collapsed.some((run) => run.id === targetId)) continue;
    found = true;
    const remaining = collapsed.filter((run) => run.id !== targetId);
    if (remaining.length > 0) partitioned.collapsedByFamily.set(key, remaining);
    else partitioned.collapsedByFamily.delete(key);
    break;
  }
  if (!found) return partitioned;
  const visibleIds = new Set(partitioned.visible.map((run) => run.id));
  visibleIds.add(targetId);
  return {
    visible: sorted.filter((run) => visibleIds.has(run.id)),
    collapsedByFamily: partitioned.collapsedByFamily,
  };
}

export function partitionFilteredRunList(input: FilterRunListInput): FilteredRunListView {
  // Family and tag views are fetched once; live run updates land in `runs`.
  const live = new Map(input.runs.map((run) => [run.id, run]));
  const withLive = (runs: readonly RunListRow[]) => runs.map((run) => live.get(run.id) ?? run);
  const source: readonly RunListRow[] = input.familyFilter
    ? withLive(input.familyRuns ?? [])
    : input.tagFilter
      ? input.tagRuns
        ? withLive(input.tagRuns)
        : input.runs
      : input.runs;
  let result: readonly RunListRow[] = selectRunList(source, runListQuery(input));
  if (input.familyFilter) {
    result = result.filter((run) => run.familyId === input.familyFilter);
  }
  // Every lane sorts together: a recent eval lists above an older product run.
  const sorted = sortRunList(result, input.sortBy);
  if (
    shouldBypassSupersededPrepareCollapse({
      status: input.statusFilter,
      manageMode: input.manageMode,
      search: input.searchQuery,
    })
  ) {
    return { visible: sorted, collapsedByFamily: new Map() };
  }
  // Collapse only against siblings present in the current visible slice so a failed
  // prepare attempt never loses its parent family disclosure row when its retry leaves Active.
  return uncollapseSelectedRun(sorted, partitionSupersededPrepareRuns(sorted), input.selectedRunId);
}

export function filterRunList(input: FilterRunListInput): readonly RunListRow[] {
  return partitionFilteredRunList(input).visible;
}

/**
 * The `Active (N)` tab count: the cards that tab shows before its local filters. Manage mode lists
 * collapsed runs, so it counts them; one revealed by selecting or expanding it stays uncounted.
 */
export function activeTabCount(input: FilterRunListInput): number {
  return filterRunList({
    ...input,
    tab: 'active',
    statusFilter: 'all',
    flowFilter: '',
    laneFilter: '',
    familyFilter: '',
    tagFilter: '',
    searchQuery: '',
    sortBy: 'newest',
    selectedRunId: undefined,
  }).length;
}

export function shouldShowRunFamilyGroups(
  familyGroups: readonly RunFamilyGroup[],
  collapsedByFamily: ReadonlyMap<string, readonly RunListRow[]>,
  familyFilter: string,
  laneFilter: RunLaneFilter,
): boolean {
  return (
    Boolean(familyFilter) ||
    laneFilter === 'comparison' ||
    familyGroups.some(
      (group) =>
        group.runs.length > 1 || (collapsedByFamily.get(runFamilyKey(group))?.length ?? 0) > 0,
    )
  );
}

type TaggedRun = Pick<RunListRow, 'tags' | 'createdAt' | 'updatedAt'>;

/** Tags of the most recently updated runs, newest first. */
function rankRecentRunTags(runs: readonly TaggedRun[], limit: number): string[] {
  const latest = new Map<string, string>();
  for (const run of runs) {
    const at = run.updatedAt || run.createdAt;
    for (const tag of normalizeRunTags(run.tags)) {
      if ((latest.get(tag) ?? '') < at) latest.set(tag, at);
    }
  }
  return [...latest]
    .sort((left, right) => right[1].localeCompare(left[1]) || left[0].localeCompare(right[0]))
    .slice(0, limit)
    .map(([tag]) => tag);
}

const rankedTagsByRuns = new WeakMap<readonly TaggedRun[], { limit: number; tags: string[] }>();

/**
 * Quick tags for a run list, ranked once per loaded run array: renders on the same rows (typing
 * in Search) reuse the ranking. The active tag is pinned on top of it if it fell off.
 */
export function recentRunTags(
  runs: readonly TaggedRun[],
  limit: number,
  activeTag = '',
): readonly string[] {
  let ranked = rankedTagsByRuns.get(runs);
  if (ranked?.limit !== limit) {
    ranked = { limit, tags: rankRecentRunTags(runs, limit) };
    rankedTagsByRuns.set(runs, ranked);
  }
  const { tags } = ranked;
  return activeTag && !tags.includes(activeTag) ? [...tags, activeTag] : tags;
}

/** Whether any run-list filter beyond the Active/All view and sort is set. */
export function hasRunListFilters(
  input: Pick<
    FilterRunListInput,
    | 'tab'
    | 'laneFilter'
    | 'statusFilter'
    | 'flowFilter'
    | 'tagFilter'
    | 'familyFilter'
    | 'searchQuery'
  >,
): boolean {
  return Boolean(
    input.tab === 'history' ||
    input.laneFilter ||
    input.statusFilter !== 'all' ||
    input.flowFilter ||
    input.tagFilter ||
    input.familyFilter ||
    input.searchQuery.trim(),
  );
}

function sortRunList(result: readonly RunListRow[], sortBy: SortOption): readonly RunListRow[] {
  switch (sortBy) {
    case 'oldest':
      return [...result].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    case 'duration':
      return [...result].sort((a, b) => (b.metrics.durationMs ?? 0) - (a.metrics.durationMs ?? 0));
    case 'project':
    case 'project-desc':
    case 'flow':
    case 'flow-desc':
    case 'status':
    case 'status-desc': {
      // Preserve main's recency-aware secondary order (newest first on ties).
      const inventoryKey = inventoryKeyForSortOption(sortBy);
      const multiplier = sortBy.endsWith('-desc') ? -1 : 1;
      return [...result].sort((a, b) => {
        const primary = compareInventoryValues(
          runInventorySortValue(a, inventoryKey),
          runInventorySortValue(b, inventoryKey),
        );
        if (primary !== 0) return primary * multiplier;
        return b.createdAt.localeCompare(a.createdAt);
      });
    }
    case 'ref':
    case 'ref-desc':
    case 'slot':
    case 'slot-desc':
    case 'runner':
    case 'runner-desc':
    case 'updated':
    case 'updated-desc': {
      const inventoryKey = inventoryKeyForSortOption(sortBy);
      const direction = sortBy.endsWith('-desc') ? 'desc' : 'asc';
      return sortInventoryRows(
        result,
        (run) => runInventorySortValue(run, inventoryKey),
        direction,
        (run) => run.id,
      );
    }
    case 'grade': {
      const order: Record<string, number> = { good: 3, ok: 2, bad: 1 };
      return [...result].sort(
        (a, b) =>
          (order[b.humanGrade?.recipe_semantic ?? ''] ?? 0) -
          (order[a.humanGrade?.recipe_semantic ?? ''] ?? 0),
      );
    }
    default:
      return result;
  }
}

function inventoryKeyForSortOption(sortBy: SortOption): RunInventorySortKey {
  if (sortBy === 'status' || sortBy === 'status-desc') return 'status';
  if (sortBy === 'flow' || sortBy === 'flow-desc') return 'flow';
  if (sortBy === 'project' || sortBy === 'project-desc') return 'project';
  if (sortBy === 'ref' || sortBy === 'ref-desc') return 'ref';
  if (sortBy === 'slot' || sortBy === 'slot-desc') return 'slot';
  if (sortBy === 'runner' || sortBy === 'runner-desc') return 'runner';
  if (sortBy === 'updated' || sortBy === 'updated-desc') return 'updated';
  return 'updated';
}
