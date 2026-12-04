import type { QueueItem, QueueRestoreTrigger } from '../contracts/dispatch.js';
import { isTerminalRunStatus, type RunStatus } from '../contracts/runs.js';
import type { SlotStatus } from '../contracts/slots.js';
import type { RunListRow } from '../runs/list-row.js';
import { taskTitleText } from '../runs/run-title.js';

/** Default execution posture applied when Overnight Mode is enabled (ADR-075). */
export const OVERNIGHT_MODE_DEFAULTS = {
  waitPolicy: 'free-slot',
  onFailure: 'isolate',
  autoDispatch: true,
} as const;

export type OvernightModeDefaults = typeof OVERNIGHT_MODE_DEFAULTS;

export interface ActiveSlotItem {
  slotId: string;
  machine: string;
  project: string;
  runId: string | null;
  title: string;
  status: string;
  lifecycle: SlotStatus['lifecycle'];
  phase: SlotStatus['phase'];
  startedAt: string | null;
  elapsedMs: number | null;
}

export type ParkedRunCategory = 'detachedCiWatch' | 'needsDecision' | 'paused';

export interface ParkedRunSummary {
  runId: string;
  project: string;
  machine: string | null;
  slotId: string | null;
  title: string;
  status: RunStatus;
  category: ParkedRunCategory;
  detachedCiWatch: boolean;
  restorePending: boolean;
  restoreQueueItemId: string | null;
  restoreTrigger: QueueRestoreTrigger | null;
  prNumber: number | null;
  prUrl: string | null;
  parkedAt: string | null;
  generation: number | null;
}

export interface ParkedRunsSummary {
  total: number;
  all: ParkedRunSummary[];
  detachedCiWatch: ParkedRunSummary[];
  needsDecision: ParkedRunSummary[];
  paused: ParkedRunSummary[];
}

export interface SlotMultiplexerSummary {
  activeSlots: {
    count: number;
    items: ActiveSlotItem[];
  };
  totalEnabledSlots: number;
  offSlotReviewsCount: number;
  restorePending: QueueItem[];
  queuedDispatches: QueueItem[];
  parkedRuns: ParkedRunsSummary;
  constrainedMachine: boolean;
}

export interface SlotMultiplexerSummaryInput {
  slots: readonly SlotStatus[];
  runs: readonly RunListRow[];
  queueItems: readonly QueueItem[];
  nowMs?: number;
}

export interface DigestParkedDecisionItem {
  runId: string;
  project: string;
  machine: string | null;
  title: string;
  restorePending: boolean;
  detachedCiWatch: boolean;
  generation: number | null;
}

export interface OvernightDigest {
  windowHours: number;
  windowStartIso: string;
  totalRunsCount: number;
  hasActivity: boolean;
  prsOpenedCount: number;
  reviewsCompletedCount: number;
  completedCount: number;
  failedCount: number;
  parkedAwaitingDecision: DigestParkedDecisionItem[];
  totalRecordedSpendUsd: number;
  pressureEventsCount: number;
  cleanRunHealth: string;
}

export interface OvernightDigestInput {
  runs: readonly RunListRow[];
  nowMs?: number;
  windowHours?: number;
}

function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isActiveQueueItem(item: QueueItem): boolean {
  return item.status === 'queued' || item.status === 'dispatching';
}

function isRestoreQueueItem(item: QueueItem): boolean {
  return item.kind === 'restore' || item.queueKind === 'restore';
}

function compareQueueItems(a: QueueItem, b: QueueItem): number {
  const dispatchingRank = (item: QueueItem) => (item.status === 'dispatching' ? 0 : 1);
  return (
    dispatchingRank(a) - dispatchingRank(b) ||
    a.priority - b.priority ||
    a.createdAt.localeCompare(b.createdAt) ||
    a.id.localeCompare(b.id)
  );
}

function resolveRunTitle(run: RunListRow): string {
  const fromSummary = run.summary ? taskTitleText(run.summary) : '';
  if (fromSummary) return fromSummary;
  const fromTicket = run.ticketData?.title ? taskTitleText(run.ticketData.title) : '';
  if (fromTicket) return fromTicket;
  return run.ticketOrPr || run.branch || run.id;
}

function resolveSlotTitle(slot: SlotStatus, run?: RunListRow): string {
  if (run) return resolveRunTitle(run);
  return (
    slot.currentTicketOrPr?.trim() || slot.taskPhase?.trim() || slot.branch?.trim() || slot.slot
  );
}

function isSlotEnabled(slot: SlotStatus): boolean {
  return slot.enabled !== false && slot.lifecycle !== 'disabled';
}

function isRunParkedZeroSlot(run: RunListRow): boolean {
  if (isTerminalRunStatus(run.status) || run.archivedAt) return false;
  if (run.detachedCiWatch === true) return true;
  const park = run.park;
  if (!park) return false;
  if (park.phase === 'restored' || park.phase === 'cancelled') return false;
  return (
    park.slotDisposition === 'freed' ||
    park.detachedCiWatch === true ||
    park.restorePending === true
  );
}

function runNeedsOperatorDecision(run: RunListRow): boolean {
  return (
    run.status === 'needs-decision' ||
    run.status === 'human-gating' ||
    run.decisions.some((decision) => !decision.resolvedAt)
  );
}

function categorizeParkedRun(run: RunListRow): ParkedRunCategory {
  if (run.detachedCiWatch === true || run.park?.detachedCiWatch === true) {
    return 'detachedCiWatch';
  }
  if (runNeedsOperatorDecision(run)) {
    return 'needsDecision';
  }
  return 'paused';
}

function isPrLink(link: { label: string; url: string }): boolean {
  return /^pr\b/i.test(link.label.trim()) || /\/pull\/\d+/i.test(link.url);
}

function resolveRunPrUrl(run: RunListRow): string | null {
  if (run.park?.detachedCiPrUrl) return run.park.detachedCiPrUrl;
  const prLink = run.links?.find(isPrLink)?.url;
  if (prLink) return prLink;
  const pub = run.prPublications?.[0]?.pr;
  if (pub?.host && pub?.repo && pub?.number) {
    return `https://${pub.host}/${pub.repo}/pull/${pub.number}`;
  }
  return null;
}

function hasPublishedPr(run: RunListRow): boolean {
  return Boolean(
    run.prNumber ||
    run.prPublications?.length ||
    run.links?.some(isPrLink) ||
    run.park?.detachedCiPrNumber ||
    run.park?.detachedCiPrUrl,
  );
}

function isReviewRun(run: RunListRow): boolean {
  return run.flowType === 'review-pr' || Boolean(run.reviewWorkspace) || Boolean(run.reviewResult);
}

function runHasPressureEvent(run: RunListRow): boolean {
  const pressurePattern = /pressure|oom|memory/i;
  if (run.pressureOverride) return true;
  if (run.error && pressurePattern.test(run.error)) return true;
  if (run.park?.restoreRefusal?.code && pressurePattern.test(run.park.restoreRefusal.code)) {
    return true;
  }
  if (
    run.park?.errors?.some(
      (err) =>
        (err.code && pressurePattern.test(err.code)) ||
        (err.message && pressurePattern.test(err.message)),
    )
  ) {
    return true;
  }
  return false;
}

function latestRunActivityMs(run: RunListRow): number | null {
  const candidates = [
    run.completedAt,
    run.updatedAt,
    run.statusChangedAt,
    run.park?.parkedAt,
    run.startedAt,
    run.createdAt,
  ];
  let latest: number | null = null;
  for (const raw of candidates) {
    const ms = parseTimestampMs(raw);
    if (ms !== null && (latest === null || ms > latest)) {
      latest = ms;
    }
  }
  return latest;
}

/**
 * Pure deterministic projection of live physical slot capacity, restore-priority
 * and dispatch queues, and 0-slot parked runs (ADR-075 Phase 3).
 */
export function buildSlotMultiplexerSummary(
  input: SlotMultiplexerSummaryInput,
): SlotMultiplexerSummary {
  const nowMs = input.nowMs ?? Date.now();
  const enabledSlots = input.slots.filter(isSlotEnabled);
  const runsById = new Map<string, RunListRow>();
  const activeRunBySlot = new Map<string, RunListRow>();

  for (const run of input.runs) {
    runsById.set(run.id, run);
    if (
      !isTerminalRunStatus(run.status) &&
      !run.archivedAt &&
      run.slotId &&
      !isRunParkedZeroSlot(run) &&
      !activeRunBySlot.has(run.slotId)
    ) {
      activeRunBySlot.set(run.slotId, run);
    }
  }

  const activeItems: ActiveSlotItem[] = [];
  for (const slot of enabledSlots) {
    const matchedRun =
      (slot.currentRunId ? runsById.get(slot.currentRunId) : undefined) ??
      activeRunBySlot.get(slot.slot);
    const runActuallyOccupyingSlot =
      matchedRun && !isTerminalRunStatus(matchedRun.status) && !isRunParkedZeroSlot(matchedRun)
        ? matchedRun
        : undefined;
    const isOccupied =
      slot.lifecycle === 'busy' ||
      slot.lifecycle === 'held' ||
      slot.agent === 'working' ||
      Boolean(runActuallyOccupyingSlot);

    if (!isOccupied) continue;

    const startedAt =
      runActuallyOccupyingSlot?.startedAt ??
      runActuallyOccupyingSlot?.createdAt ??
      slot.dispatchedAt ??
      null;
    const startedMs = parseTimestampMs(startedAt);
    const elapsedMs = startedMs !== null ? Math.max(0, nowMs - startedMs) : null;

    activeItems.push({
      slotId: slot.slot,
      machine: slot.machine,
      project: runActuallyOccupyingSlot?.project ?? slot.project,
      runId: runActuallyOccupyingSlot?.id ?? slot.currentRunId ?? null,
      title: resolveSlotTitle(slot, runActuallyOccupyingSlot),
      status: runActuallyOccupyingSlot?.status ?? slot.phase ?? slot.lifecycle,
      lifecycle: slot.lifecycle,
      phase: slot.phase,
      startedAt,
      elapsedMs,
    });
  }

  activeItems.sort(
    (a, b) => a.project.localeCompare(b.project) || a.slotId.localeCompare(b.slotId),
  );

  const activeQueue = input.queueItems.filter(isActiveQueueItem);
  const restorePending = activeQueue.filter(isRestoreQueueItem).sort(compareQueueItems);
  const queuedDispatches = activeQueue
    .filter((item) => !isRestoreQueueItem(item))
    .sort(compareQueueItems);

  const restoreQueueByRunId = new Map<string, QueueItem>();
  for (const item of restorePending) {
    if (item.restoreRunId && !restoreQueueByRunId.has(item.restoreRunId)) {
      restoreQueueByRunId.set(item.restoreRunId, item);
    }
  }

  const parkedAll: ParkedRunSummary[] = [];
  const detachedCiWatch: ParkedRunSummary[] = [];
  const needsDecision: ParkedRunSummary[] = [];
  const paused: ParkedRunSummary[] = [];
  let offSlotReviewsCount = 0;

  for (const run of input.runs) {
    if (!isTerminalRunStatus(run.status) && !run.archivedAt && !run.slotId && run.reviewWorkspace) {
      if (!isRunParkedZeroSlot(run)) {
        offSlotReviewsCount += 1;
      }
    }
    if (!isRunParkedZeroSlot(run)) continue;

    const queuedRestore = restoreQueueByRunId.get(run.id);
    const category = categorizeParkedRun(run);
    const summary: ParkedRunSummary = {
      runId: run.id,
      project: run.project,
      machine: run.park?.machine ?? null,
      slotId: run.park?.slotId ?? run.slotId ?? null,
      title: resolveRunTitle(run),
      status: run.status,
      category,
      detachedCiWatch: run.detachedCiWatch === true || run.park?.detachedCiWatch === true,
      restorePending: Boolean(run.park?.restorePending || queuedRestore),
      restoreQueueItemId: run.park?.restoreQueueItemId ?? queuedRestore?.id ?? null,
      restoreTrigger: run.park?.restoreTrigger ?? queuedRestore?.restoreTrigger ?? null,
      prNumber: run.prNumber ?? run.park?.detachedCiPrNumber ?? null,
      prUrl: resolveRunPrUrl(run),
      parkedAt: run.park?.parkedAt ?? run.updatedAt ?? null,
      generation: run.park?.generation ?? null,
    };

    parkedAll.push(summary);
    if (category === 'detachedCiWatch') detachedCiWatch.push(summary);
    else if (category === 'needsDecision') needsDecision.push(summary);
    else paused.push(summary);
  }

  const sortParked = (a: ParkedRunSummary, b: ParkedRunSummary) =>
    Number(b.restorePending) - Number(a.restorePending) ||
    (b.parkedAt ?? '').localeCompare(a.parkedAt ?? '') ||
    a.runId.localeCompare(b.runId);

  parkedAll.sort(sortParked);
  detachedCiWatch.sort(sortParked);
  needsDecision.sort(sortParked);
  paused.sort(sortParked);

  // Determine whether any project with active work runs on a constrained (<= 2 slot) pool.
  const enabledSlotsByProject = new Map<string, number>();
  for (const slot of enabledSlots) {
    enabledSlotsByProject.set(slot.project, (enabledSlotsByProject.get(slot.project) ?? 0) + 1);
  }

  const activeProjects = new Set<string>();
  for (const slot of activeItems) activeProjects.add(slot.project);
  for (const item of activeQueue) activeProjects.add(item.project);
  for (const run of parkedAll) activeProjects.add(run.project);
  for (const run of input.runs) {
    if (!isTerminalRunStatus(run.status) && !run.archivedAt) {
      activeProjects.add(run.project);
    }
  }

  let constrainedMachine = false;
  for (const project of activeProjects) {
    const count = enabledSlotsByProject.get(project) ?? 0;
    if (count > 0 && count <= 2) {
      constrainedMachine = true;
      break;
    }
  }

  return {
    activeSlots: {
      count: activeItems.length,
      items: activeItems,
    },
    totalEnabledSlots: enabledSlots.length,
    offSlotReviewsCount,
    restorePending,
    queuedDispatches,
    parkedRuns: {
      total: parkedAll.length,
      all: parkedAll,
      detachedCiWatch,
      needsDecision,
      paused,
    },
    constrainedMachine,
  };
}

/**
 * Pure deterministic Morning / Overnight Digest over runs active or settled
 * within the trailing `windowHours` window (default 14h).
 */
export function buildOvernightDigest(input: OvernightDigestInput): OvernightDigest {
  const nowMs = input.nowMs ?? Date.now();
  const windowHours =
    typeof input.windowHours === 'number' &&
    Number.isFinite(input.windowHours) &&
    input.windowHours > 0
      ? input.windowHours
      : 14;
  const windowStartMs = nowMs - windowHours * 3_600_000;
  const windowStartIso = new Date(windowStartMs).toISOString();

  const inWindowRuns = input.runs.filter((run) => {
    if (run.archivedAt) return false;
    const activityMs = latestRunActivityMs(run);
    return activityMs !== null && activityMs >= windowStartMs;
  });

  let prsOpenedCount = 0;
  let reviewsCompletedCount = 0;
  let completedCount = 0;
  let failedCount = 0;
  let totalSpendRaw = 0;
  let pressureEventsCount = 0;
  const parkedAwaitingDecision: DigestParkedDecisionItem[] = [];

  for (const run of inWindowRuns) {
    if (hasPublishedPr(run)) {
      prsOpenedCount += 1;
    }
    if (run.status === 'done') {
      completedCount += 1;
      if (isReviewRun(run)) {
        reviewsCompletedCount += 1;
      }
    } else if (run.status === 'failed') {
      failedCount += 1;
    }

    const spend = run.metrics?.costEstimate;
    if (typeof spend === 'number' && Number.isFinite(spend) && spend > 0) {
      totalSpendRaw += spend;
    }

    if (runHasPressureEvent(run)) {
      pressureEventsCount += 1;
    }

    if (isRunParkedZeroSlot(run) && runNeedsOperatorDecision(run)) {
      parkedAwaitingDecision.push({
        runId: run.id,
        project: run.project,
        machine: run.park?.machine ?? null,
        title: resolveRunTitle(run),
        restorePending: Boolean(run.park?.restorePending),
        detachedCiWatch: run.detachedCiWatch === true || run.park?.detachedCiWatch === true,
        generation: run.park?.generation ?? null,
      });
    }
  }

  parkedAwaitingDecision.sort(
    (a, b) =>
      Number(b.restorePending) - Number(a.restorePending) ||
      a.project.localeCompare(b.project) ||
      a.runId.localeCompare(b.runId),
  );

  const totalRecordedSpendUsd = Math.round(totalSpendRaw * 10000) / 10000;
  const cleanRunHealth =
    pressureEventsCount === 0
      ? '0 pressure stalls'
      : `${pressureEventsCount} pressure ${pressureEventsCount === 1 ? 'event' : 'events'}`;

  return {
    windowHours,
    windowStartIso,
    totalRunsCount: inWindowRuns.length,
    hasActivity: inWindowRuns.length > 0,
    prsOpenedCount,
    reviewsCompletedCount,
    completedCount,
    failedCount,
    parkedAwaitingDecision,
    totalRecordedSpendUsd,
    pressureEventsCount,
    cleanRunHealth,
  };
}
