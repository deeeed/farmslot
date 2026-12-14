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
  /** When the oldest open approval or question was asked. Absent when none, or on older hosts. */
  pendingRequestSince?: string;
  /** When the oldest input still in the queue was queued. Absent when none, or on older hosts. */
  queuedInputSince?: string;
  /** Active inputs for this session generation on list and read responses. Absent on older hosts. */
  queuedCount?: number;
}
