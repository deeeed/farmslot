import type { Run, RunnerPromptAcceptance, WorkerSignal } from '@farmslot/protocol';
import { resolveReviewMode } from '@farmslot/review-dispatch';

import { reviewPRIdentity } from '../review/pr-identity.js';
import { WarmReviewRefusal } from '../review/session-mode.js';

export const REVIEW_STARTUP_TIMEOUT_MS = 300_000;

export interface ReviewTmuxOperationResult {
  exists?: boolean;
  launch?: {
    resumeCommandId?: string;
    resumeSessionId?: string;
    startedAt?: string;
    signalAttemptId?: string;
  };
  startedAt?: string;
  stopped?: boolean;
  signalAttemptId?: string;
  /** Set when the launch answered Codex's Folder access screen with Open restricted. */
  folderAccess?: 'restricted';
}

/** Native prompt acceptance and task progress are independent startup evidence. */
export function reviewTmuxStartupState(
  signal: WorkerSignal | null,
  acceptance: RunnerPromptAcceptance | null,
  timing?: { startedAt: string; now: number; retainedSessionId?: string },
): 'acknowledged' | 'starting' | 'blocked' {
  const started = timing ? Date.parse(timing.startedAt) : NaN;
  const signalTime = signal?.timestamp ? Date.parse(signal.timestamp) : NaN;
  const freshSignal = Boolean(
    signal && (!Number.isFinite(started) || (Number.isFinite(signalTime) && signalTime >= started)),
  );
  if (
    timing?.retainedSessionId
      ? acceptance?.sessionId === timing.retainedSessionId
      : freshSignal || acceptance
  )
    return 'acknowledged';
  if (timing && Number.isFinite(started) && timing.now - started >= REVIEW_STARTUP_TIMEOUT_MS)
    return 'blocked';
  return 'starting';
}

export function verifiedWarmReviewSessionId(run: Run): string | undefined {
  if (resolveReviewMode({ run }) !== 'warm') return undefined;
  const trace = run.repeatReviewContext?.session;
  const pr = reviewPRIdentity({ ticketOrPr: run.ticketOrPr, prWork: run.prWork });
  if (
    !trace ||
    trace.mode !== 'warm' ||
    trace.continuity !== 'resumed' ||
    !trace.reviewId ||
    !trace.priorRunId ||
    !trace.priorSessionId ||
    !trace.lastReviewedHeadSha
  )
    throw new WarmReviewRefusal(
      'missing-session',
      'no verified retained reviewer session and last reviewed head are available',
    );
  if (
    !pr ||
    trace.repository?.toLowerCase() !== pr.repository.toLowerCase() ||
    trace.prNumber !== pr.prNumber
  )
    throw new WarmReviewRefusal(
      'pr-mismatch',
      'the retained reviewer belongs to a different repository/PR',
    );
  return trace.priorSessionId;
}
