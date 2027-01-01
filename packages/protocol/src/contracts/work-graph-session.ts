import type { RunStatus } from './runs/status.js';
import type { WorkNodeStatus } from './work-graph.js';

/**
 * ADR-078 `session` work nodes: a native chat session (Co-Pilot Lead, worker lane, reviewer)
 * placed on a WorkGraph beside backlog and reference nodes. The node never dispatches; its
 * status is a projection of gateway-observed native-session and run lifecycle state.
 */
export type WorkSessionRole = 'lead' | 'worker' | 'reviewer' | 'refinement' | 'other';

export const WORK_SESSION_ROLES: readonly WorkSessionRole[] = [
  'lead',
  'worker',
  'reviewer',
  'refinement',
  'other',
];

/** Native session lifecycle states the gateway observes (mirrors `NativeSessionInfo.state`). */
export type WorkSessionLifecycleState =
  | 'starting'
  | 'idle'
  | 'waiting'
  | 'running'
  | 'closing'
  | 'closed'
  | 'failed';

export const WORK_SESSION_LABEL_MAX = 120;

export interface WorkNodeSession {
  nativeSessionId: string;
  executionNodeId: string;
  slotId?: string;
  runId?: string;
  role?: WorkSessionRole;
  label?: string;
  /** Native owner the gateway observed; scopes the lifecycle subscription for this node. */
  ownerPrincipalId?: string;
  /** Last native lifecycle state the gateway observed for this session. */
  observedState?: WorkSessionLifecycleState;
  /** True while the gateway observed an open question/approval request on the session. */
  pendingRequest?: boolean;
  /** Last run status the gateway observed for `runId`. */
  observedRunStatus?: RunStatus;
  observedAt?: string;
}

export interface WorkSessionObservation {
  sessionState?: WorkSessionLifecycleState;
  pendingRequest?: boolean;
  runStatus?: RunStatus;
  /** Whether a terminal run succeeded; only read when `runStatus` is terminal. */
  runSucceeded?: boolean;
}

const RUN_TERMINAL = new Set<RunStatus>(['done', 'failed', 'cancelled']);
const RUN_GATED = new Set<RunStatus>(['human-gating', 'needs-decision', 'blocked']);

/**
 * Deterministic node status for a session node. A terminal run outcome wins over the chat
 * state; then an operator-facing wait; then the session's own lifecycle. Unknown input keeps
 * the node `planned` so nothing is inferred from absent evidence.
 */
export function projectSessionNodeStatus(observation: WorkSessionObservation): WorkNodeStatus {
  const { runStatus, sessionState } = observation;
  if (runStatus && RUN_TERMINAL.has(runStatus)) {
    if (runStatus === 'cancelled') return 'skipped';
    return runStatus === 'done' && observation.runSucceeded !== false ? 'succeeded' : 'failed';
  }
  if (observation.pendingRequest) return 'gated';
  if (runStatus && RUN_GATED.has(runStatus)) return 'gated';
  if (sessionState === 'failed') return 'failed';
  if (sessionState === 'starting' || sessionState === 'running' || sessionState === 'waiting') {
    return 'running';
  }
  if (runStatus) return runStatus === 'created' ? 'queued' : 'running';
  if (sessionState === 'idle') return 'ready';
  if (sessionState === 'closing' || sessionState === 'closed') return 'succeeded';
  return 'planned';
}

/** Command Center hash route for a session node (`#native?...`, falling back to run/slot). */
export function workNodeSessionRoute(session: WorkNodeSession): string {
  const query = new URLSearchParams({
    sessionId: session.nativeSessionId,
    executionNodeId: session.executionNodeId,
  });
  return `#native?${query.toString()}`;
}

export function isWorkNodeSession(value: unknown): value is WorkNodeSession {
  if (!value || typeof value !== 'object') return false;
  const session = value as Partial<WorkNodeSession>;
  return (
    typeof session.nativeSessionId === 'string' &&
    session.nativeSessionId.trim().length > 0 &&
    typeof session.executionNodeId === 'string' &&
    session.executionNodeId.trim().length > 0
  );
}

/** Caller-supplied session identity for `workGraph.addNode` with `kind: 'session'`. */
export type WorkGraphSessionNodeSpec = Pick<
  WorkNodeSession,
  'nativeSessionId' | 'executionNodeId' | 'slotId' | 'runId' | 'role' | 'label'
>;
