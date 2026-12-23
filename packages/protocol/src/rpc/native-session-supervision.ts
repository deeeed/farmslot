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

export interface WaitingNativeSessionCandidate {
  id: string;
  executionNodeId: string;
  state: NativeSessionInfo['state'];
  workerManaged?: boolean;
  pendingRequestSince?: string;
}

export interface NativeSessionTargetRef {
  sessionId: string;
  executionNodeId?: string;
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
  if (session.state === 'closed' || session.state === 'closing' || session.state === 'failed') {
    return false;
  }
  if (
    copilotNativeSession &&
    session.id === copilotNativeSession.sessionId &&
    (session.executionNodeId || 'local') === (copilotNativeSession.executionNodeId || 'local')
  ) {
    return false;
  }
  return Boolean(session.pendingRequestSince);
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
