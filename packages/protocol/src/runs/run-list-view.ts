import {
  type FlowType,
  hasUnsettledRunExecution,
  isActiveListRun,
  isTerminalRunStatus,
  normalizeRunTags,
  PipelineSteps,
  type Run,
  type RunLane,
  type RunStatus,
} from '../contracts/runs.js';
import type { SlotStatus } from '../contracts/slots.js';
import { compareText } from '../text-order.js';

import { evalRunSearchTerms } from './eval-run-display.js';
import { isEvalRun } from './eval-runs.js';
import { runLinkedTicketRefs } from './linked-tickets.js';
import type { RunListRow } from './list-row.js';
import { runFamilyKey } from './run-family-groups.js';
import type { RunListProjection } from './run-list-filter.js';
import { resolveRunSlotId } from './slot-resolution.js';

export type RunListLaneFilter = RunLane | 'product';

/** `active` follows `isActiveListRun`, `history` keeps terminal runs, `all` keeps every run. */
export type RunListScope = 'active' | 'running' | 'failed' | 'history' | 'all';

/** Preserve active links and the gateway's combined active feed. Only the Runs UI splits it. */
export type RunsTab = Exclude<RunListScope, 'running'>;

export function runTabQuery(
  tab: RunsTab,
  status?: RunStatus,
): Pick<RunListQuery, 'scope' | 'status'> {
  if (tab === 'active') return { scope: 'running' };
  if (tab === 'failed') return { scope: 'failed', status: 'failed' };
  return { scope: tab, status };
}

export function countRunTabs(
  runs: readonly (RunListRow | RunListProjection)[],
  filters: Pick<RunListQuery, 'projects' | 'machines' | 'slotMachines'> = {},
) {
  let activeCount = 0;
  let failedCount = 0;
  for (const run of runs) {
    if (!isActiveListRun(run)) continue;
    if (filters.projects?.length && !filters.projects.includes(run.project)) continue;
    if (filters.machines?.length && !onMachines(run, filters.machines, filters.slotMachines))
      continue;
    if (run.status === 'failed') failedCount++;
    else activeCount++;
  }
  return { activeCount, failedCount };
}

export interface RunListQuery {
  scope: RunListScope;
  projects?: readonly string[];
  machines?: readonly string[];
  /** Fleet slot to machine. A slot missing here matches a machine by its `<machine>-` prefix. */
  slotMachines?: ReadonlyMap<string, string>;
  status?: RunStatus;
  flow?: FlowType;
  /** A lane, or `product`: every lane except the eval/comparison lane ("Hide evals"). */
  lane?: RunListLaneFilter;
  tag?: string;
  search?: string;
}

/**
 * The runs a run list shows, in input order. Command Center and Companion both list through this.
 * A version-list projection selects exactly as the run it was made from.
 */
export function selectRunList<R extends Run | RunListRow | RunListProjection>(
  runs: readonly R[],
  query: RunListQuery,
): R[] {
  const [tag] = normalizeRunTags(query.tag ? [query.tag] : []);
  const search = query.search?.trim().toLowerCase();
  return runs.filter(
    (run: Run | RunListRow | RunListProjection) =>
      inScope(run, query.scope) &&
      (!query.projects?.length || query.projects.includes(run.project)) &&
      (!query.machines?.length || onMachines(run, query.machines, query.slotMachines)) &&
      (!query.status || run.status === query.status) &&
      (!query.flow || run.flowType === query.flow) &&
      (!query.lane || (query.lane === 'product' ? !isEvalRun(run) : run.lane === query.lane)) &&
      (!tag || normalizeRunTags(run.tags).includes(tag)) &&
      (!search || matchesSearch(run, search)),
  );
}

/** The `slotMachines` map for a fleet snapshot. */
export function slotMachineMap(
  slots: readonly Pick<SlotStatus, 'slot' | 'machine'>[],
): Map<string, string> {
  return new Map(slots.map((slot) => [slot.slot, slot.machine]));
}

/** Incoming runs replace stored runs with the same id; newest first. */
export function mergeRunsById(
  existing: readonly RunListRow[],
  incoming: readonly RunListRow[],
): RunListRow[] {
  const byId = new Map(existing.map((run) => [run.id, run]));
  for (const run of incoming) byId.set(run.id, run);
  return [...byId.values()].sort((left, right) => compareText(right.createdAt, left.createdAt));
}

export type FailedPrepareAttemptRun = Pick<RunListRow, 'status' | 'steps'> &
  Partial<Pick<RunListRow, 'archivedAt' | 'decisions'>>;

export type SupersededPrepareRun = Pick<
  RunListRow,
  'id' | 'project' | 'familyId' | 'status' | 'createdAt' | 'steps'
> &
  Partial<Pick<RunListRow, 'archivedAt' | 'decisions'>>;

export interface SupersededPreparePartition<R> {
  visible: R[];
  collapsedByFamily: Map<string, R[]>;
}

export interface SupersededPrepareCollapseBypassInput {
  status?: RunStatus | 'all';
  manageMode?: boolean;
  search?: string;
  includeSupersededPrepare?: boolean;
}

/**
 * Shared collapse-bypass predicate for Command Center and Companion run lists:
 * keeps superseded failed `prepare` attempts visible for explicit failed status,
 * bulk management, or search queries.
 */
export function shouldBypassSupersededPrepareCollapse(
  input: SupersededPrepareCollapseBypassInput,
): boolean {
  return (
    input.status === 'failed' ||
    Boolean(input.manageMode) ||
    Boolean(input.search?.trim()) ||
    Boolean(input.includeSupersededPrepare)
  );
}

/**
 * True only for unarchived, settled runs that failed during `prepare` without unresolved decisions
 * and without executing any step after `prepare`.
 */
export function isFailedPrepareAttempt(run: FailedPrepareAttemptRun): boolean {
  if (run.status !== 'failed' || run.archivedAt) return false;
  if (hasUnsettledRunExecution(run)) return false;
  if ((run.decisions ?? []).some((decision) => !decision.resolvedAt)) return false;
  const prepareIndex = run.steps.findIndex(
    (step) => step.name === PipelineSteps.PREPARE && step.status === 'failed',
  );
  if (prepareIndex === -1) return false;
  for (let index = prepareIndex + 1; index < run.steps.length; index += 1) {
    const step = run.steps[index];
    if (
      step.status === 'running' ||
      step.status === 'done' ||
      step.status === 'failed' ||
      Boolean(step.startedAt?.trim())
    ) {
      return false;
    }
  }
  return true;
}

function passedPrepareStep(run: SupersededPrepareRun): boolean {
  if (run.steps.some((step) => step.name === PipelineSteps.PREPARE && step.status === 'done')) {
    return true;
  }
  return run.status === 'done';
}

/**
 * Splits `runs` into visible top-level rows and superseded failed `prepare` attempts keyed by
 * `runFamilyKey(run)` in O(|allRuns| + |runs|). Only collapses a failed `prepare` attempt
 * when `allRuns` contains a strictly newer sibling in the same project and family that passed
 * `prepare`.
 */
export function partitionSupersededPrepareRuns<R extends SupersededPrepareRun>(
  runs: readonly R[],
  allRuns: readonly SupersededPrepareRun[] = runs,
): SupersededPreparePartition<R> {
  const newestPassingByFamily = new Map<string, string>();
  for (const sibling of allRuns) {
    if (!passedPrepareStep(sibling)) continue;
    const key = runFamilyKey(sibling);
    const current = newestPassingByFamily.get(key);
    if (current === undefined || sibling.createdAt > current) {
      newestPassingByFamily.set(key, sibling.createdAt);
    }
  }

  const visible: R[] = [];
  const collapsedByFamily = new Map<string, R[]>();
  for (const run of runs) {
    if (isFailedPrepareAttempt(run)) {
      const key = runFamilyKey(run);
      const newestPassingCreatedAt = newestPassingByFamily.get(key);
      if (newestPassingCreatedAt !== undefined && newestPassingCreatedAt > run.createdAt) {
        const collapsed = collapsedByFamily.get(key);
        if (collapsed) collapsed.push(run);
        else collapsedByFamily.set(key, [run]);
        continue;
      }
    }
    visible.push(run);
  }
  return { visible, collapsedByFamily };
}

/**
 * The active runs a run list shows as rows: failed prepares that a newer active retry superseded
 * are collapsed there, so the active counts of every app leave them out.
 */
export function selectVisibleActiveRuns(
  runs: readonly RunListRow[],
  query: Omit<RunListQuery, 'scope'> = {},
): RunListRow[] {
  return partitionSupersededPrepareRuns(selectRunList(runs, { ...query, scope: 'active' })).visible;
}

function slotOf(run: Run | RunListRow | RunListProjection): string | null {
  return 'projected' in run ? run.slotId : resolveRunSlotId(run);
}

function inScope(run: Run | RunListRow | RunListProjection, scope: RunListScope): boolean {
  if (scope === 'running') return !isTerminalRunStatus(run.status);
  if (scope === 'failed') return run.status === 'failed' && !run.archivedAt;
  if (scope === 'active') return isActiveListRun(run);
  if (scope === 'history') return isTerminalRunStatus(run.status);
  return true;
}

function onMachines(
  run: Run | RunListRow | RunListProjection,
  machines: readonly string[],
  slotMachines: ReadonlyMap<string, string> | undefined,
): boolean {
  const slotId = slotOf(run);
  if (!slotId) return false;
  const machine = slotMachines?.get(slotId);
  if (machine) return machines.includes(machine);
  return machines.some((name) => slotId === name || slotId.startsWith(`${name}-`));
}

function matchesSearch(run: Run | RunListRow | RunListProjection, search: string): boolean {
  return [
    run.ticketOrPr,
    run.summary,
    ...('projected' in run ? run.linkedTicketRefs : runLinkedTicketRefs(run)),
    slotOf(run),
    run.metrics.disposition?.replace(/_/g, ' '),
    ...(run.tags ?? []),
    ...evalRunSearchTerms(run),
  ].some((value) => value?.toLowerCase().includes(search));
}
