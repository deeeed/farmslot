import type { RunStatus, RunStep } from '../contracts/runs.js';
import { QUEUED_FOR_SLOT_LABEL, runSlotQueueWait } from '../contracts/slot-queue-wait.js';
import type { RunListRow } from '../runs/list-row.js';

export const MAX_OPS_DOCK_RUNS = 5;

export const OPS_DOCK_ATTENTION_RUN_STATUS_RANK: Partial<Record<RunStatus, number>> = {
  'needs-decision': 0,
  'human-gating': 1,
  blocked: 2,
  'review-failed': 3,
  failed: 4,
};

export interface OpsDockActiveRunSummary {
  id: string;
  shortId: string;
  project: string;
  ticketOrPr: string;
  status: RunStatus;
  /** The badge text: the status, or `Queued` while the run waits for a busy slot. */
  statusLabel: string;
  needsAttention: boolean;
  slotId: string | null;
  activeStep?: string;
}

export interface OpsDockActiveRunsSelection {
  activeRuns: OpsDockActiveRunSummary[];
  totalActiveRuns: number;
  overflowRunCount: number;
}

export function isOpsDockAttentionRunStatus(status: RunStatus): boolean {
  return OPS_DOCK_ATTENTION_RUN_STATUS_RANK[status] !== undefined;
}

/** Extract a string `kind` discriminant from a decision payload or context record. */
export function readDecisionRecordKind(record: unknown): string | undefined {
  if (record && typeof record === 'object') {
    const kind = Reflect.get(record, 'kind');
    if (typeof kind === 'string') return kind;
  }
  return undefined;
}

/** Return the currently running step name, or the latest failed step name as fallback. */
export function activeRunStepName(steps: readonly RunStep[] | undefined): string | undefined {
  if (!steps?.length) return undefined;
  const running = steps.find((step) => step.status === 'running');
  if (running) return running.name;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    if (step?.status === 'failed') return step.name;
  }
  return undefined;
}

export function opsDockTimestampMs(iso: string | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** Sort pending ops-dock decisions newest-first without mutating the caller's array. */
export function sortOpsDockDecisions<T extends { createdAt: string }>(
  decisions: readonly T[],
): T[] {
  return decisions
    .slice()
    .sort((a, b) => opsDockTimestampMs(b.createdAt) - opsDockTimestampMs(a.createdAt));
}

/**
 * Sort active runs by operator attention priority (then most recently updated) and cap
 * the visible list while reporting overflow count.
 */
export function selectOpsDockActiveRuns(
  runs: readonly RunListRow[],
  maxRuns: number = MAX_OPS_DOCK_RUNS,
): OpsDockActiveRunsSelection {
  const sorted = runs.slice().sort((a, b) => {
    const rankA = OPS_DOCK_ATTENTION_RUN_STATUS_RANK[a.status] ?? 99;
    const rankB = OPS_DOCK_ATTENTION_RUN_STATUS_RANK[b.status] ?? 99;
    if (rankA !== rankB) return rankA - rankB;
    return (
      opsDockTimestampMs(b.updatedAt || b.createdAt) -
      opsDockTimestampMs(a.updatedAt || a.createdAt)
    );
  });

  const totalActiveRuns = sorted.length;
  const overflowRunCount = Math.max(0, totalActiveRuns - maxRuns);
  const activeRuns: OpsDockActiveRunSummary[] = sorted.slice(0, maxRuns).map((run) => {
    const activeStep = activeRunStepName(run.steps);
    return {
      id: run.id,
      shortId: run.id.slice(0, 8),
      project: run.project,
      ticketOrPr: run.ticketOrPr,
      status: run.status,
      statusLabel: runSlotQueueWait(run) ? QUEUED_FOR_SLOT_LABEL : run.status,
      needsAttention: isOpsDockAttentionRunStatus(run.status),
      slotId: run.slotId,
      ...(activeStep ? { activeStep } : {}),
    };
  });

  return { activeRuns, totalActiveRuns, overflowRunCount };
}
