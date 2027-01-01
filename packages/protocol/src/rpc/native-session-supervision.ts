import type { NativeSessionInfo } from './native-session.js';

export interface NativeProcessExitEvidence {
  /** Null when the process exited by signal or its exit was not observed. */
  exitCode: number | null;
  signal: string | null;
  /** Bounded diagnostic tail with credentials removed. */
  stderrTail: string[];
}

/** How long a session has waited, so a supervisor can tell a stuck session from a busy one. */
export interface NativeSessionWaiting {
  /** When the running turn started; cleared when it completes. Absent on older hosts. */
  turnStartedAt?: string;
  /** When the newest turn started, kept after it completes. Absent on older hosts. */
  lastTurnStartedAt?: string;
  /** When the oldest open approval or question was asked. Absent when none, or on older hosts. */
  pendingRequestSince?: string;
  /** The request `pendingRequestSince` refers to. Absent when none, or on older hosts. */
  pendingRequestId?: string;
  /** When the oldest input still in the queue was queued. Absent when none, or on older hosts. */
  queuedInputSince?: string;
  /** Active inputs for this session generation on list and read responses. Absent on older hosts. */
  queuedCount?: number;
}

export interface NativeSessionPendingRequestSignal {
  state: NativeSessionInfo['state'];
  pendingRequestSince?: string;
  pendingRequestId?: string;
}

export interface NativeSessionPendingRequestEvent {
  request?: { id?: string };
  responseState?: 'unknown';
}

export interface WaitingNativeSessionCandidate extends NativeSessionPendingRequestSignal {
  id: string;
  executionNodeId: string;
  workerManaged?: boolean;
}

export interface NativeSessionTargetRef {
  sessionId: string;
  executionNodeId?: string;
}

/**
 * True when a live native session is actively waiting on an unanswered operator approval or
 * question. Requires an explicit pending-request signal (`pendingRequests` or
 * `pendingRequestSince`) so transient `state === 'waiting'` during ordinary sends and
 * queued-message handoffs never marks a session as needing the operator.
 */
export function nativeSessionHasPendingRequest(
  session: NativeSessionPendingRequestSignal | null | undefined,
  pendingRequests?: readonly NativeSessionPendingRequestEvent[],
  metadataOmitted?: { pendingRequests?: number } | null,
): boolean {
  if (!session) return false;
  if (session.state === 'closed' || session.state === 'closing' || session.state === 'failed') {
    return false;
  }
  if ((metadataOmitted?.pendingRequests ?? 0) > 0) return true;
  if (pendingRequests !== undefined) {
    return pendingRequests.some((event) => Boolean(event.request) && !event.responseState);
  }
  return Boolean(session.pendingRequestSince);
}

/**
 * True when a standalone native session (not worker-managed and not Co-Pilot's own session)
 * is live and actively waiting on an open approval or question request. Requires the producer's
 * `pendingRequestSince` signal so transient `state === 'waiting'` during ordinary sends does not
 * produce false waiting badges.
 */
export function isStandaloneNativeSessionWaiting(
  session: WaitingNativeSessionCandidate,
  copilotNativeSession?: NativeSessionTargetRef | null,
): boolean {
  if (session.workerManaged) return false;
  if (
    copilotNativeSession &&
    session.id === copilotNativeSession.sessionId &&
    (session.executionNodeId || 'local') === (copilotNativeSession.executionNodeId || 'local')
  ) {
    return false;
  }
  return nativeSessionHasPendingRequest(session);
}

/** Filters standalone native sessions that currently need operator input or approval. */
export function selectWaitingStandaloneNativeSessions<T extends WaitingNativeSessionCandidate>(
  sessions: readonly T[],
  copilotNativeSession?: NativeSessionTargetRef | null,
): T[] {
  return sessions.filter((session) =>
    isStandaloneNativeSessionWaiting(session, copilotNativeSession),
  );
}
