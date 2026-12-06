export type RunStatus =
  | 'created'
  | 'grading'
  | 'writing-task'
  | 'slot-finding'
  | 'preparing'
  | 'dispatching'
  | 'monitoring'
  | 'reviewing'
  | 'fixing'
  | 'review-failed'
  | 'reconciling'
  | 'completing'
  | 'human-gating'
  | 'needs-decision'
  | 'ci-watching'
  | 'paused'
  | 'done'
  | 'blocked'
  | 'failed'
  | 'cancelled';

export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ['done', 'failed', 'cancelled'];

export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = [
  'grading',
  'writing-task',
  'slot-finding',
  'preparing',
  'dispatching',
  'monitoring',
  'reviewing',
  'fixing',
  'reconciling',
  'completing',
  'ci-watching',
];

export function isTerminalRunStatus(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.includes(status);
}

/**
 * Runs eligible for activate-on-slot re-bind (ADR-024 §7 addendum): terminal
 * runs plus `blocked` (a run parked at a gate the operator can re-engage).
 * Active runs (preparing/dispatching/monitoring/…) and `created` are excluded —
 * re-driving them from PREPARE would kill a live worker or pre-empt normal
 * dispatch. Shared by the gateway guard and all UI entry points so the
 * server and client agree on which runs show/accept the action.
 */
export function canActivateRunOnSlot(status: RunStatus): boolean {
  return isTerminalRunStatus(status) || status === 'blocked';
}

export type RunStepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

export interface RunStep {
  name: string;
  status: RunStepStatus;
  detail?: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  /**
   * Time the step waited for a slot, a resource claim or the dispatch queue
   * rather than working. Waits inside the step are part of `durationMs`; the
   * first step's share also carries the dispatch-queue wait before the run
   * existed (`Run.queuedAt` to `Run.createdAt`). Resets with `startedAt`.
   */
  queuedMs?: number;
  /** Set while the step waits; that open wait counts as queue time until it ends. */
  queuedSince?: string;
  /** When the step last made real progress (a stage line, structured worker progress). */
  lastProgressAt?: string;
  inputs?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  /**
   * Set only on a `run.list` row's step that left out inputs or output values
   * (see `payloadTrimmed` on decisions). Absent on `run.get`, `run.forSlot` and
   * run events, which carry the full step. A reader that needs them fetches the run.
   */
  outputsTrimmed?: true;
}

export type WorkerTerminalDisposition =
  | 'fixed'
  | 'already_fixed'
  | 'not_reproducible'
  | 'blocked'
  | 'failed';

export interface WorkerTerminalEvidence {
  reportPath?: string;
  artifacts?: string[];
  confidence?: 'low' | 'medium' | 'high';
}

// ─── Script Output ───

export interface ScriptOutput {
  requestId: string;
  stream: 'stdout' | 'stderr';
  data: string;
  timestamp: number;
}

export interface ScriptComplete {
  requestId: string;
  exitCode: number;
  duration: number;
  error?: string;
  artifactRoot?: string;
}
