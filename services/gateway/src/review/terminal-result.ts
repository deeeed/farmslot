export class TerminalReviewArtifactError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TerminalReviewArtifactError';
  }
}

export class ReviewerExitedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ReviewerExitedError';
  }
}

export class ReviewSnapshotUnavailableError extends Error {
  readonly missingReason?: string;
  readonly detail?: string;

  constructor(missingReason?: string, detail?: string, cause?: unknown) {
    const suffix = [missingReason?.trim(), detail?.trim()].filter(Boolean).join(': ');
    super(
      suffix
        ? `Native reviewer requires immutable captured base/head commits (${suffix})`
        : 'Native reviewer requires immutable captured base/head commits',
      cause !== undefined ? { cause } : undefined,
    );
    this.name = 'ReviewSnapshotUnavailableError';
    if (missingReason) this.missingReason = missingReason;
    if (detail) this.detail = detail;
  }
}

export function reviewerExitForNativeSnapshot(
  snapshot: NativeSessionReadResult,
  cause?: unknown,
): ReviewerExitedError | GatewayMethodError | undefined {
  const session = snapshot.session;
  if (
    !['closed', 'failed'].includes(session.state) ||
    (!session.processStopped && session.processPid)
  )
    return undefined;
  const authError = classifyRunnerAuthRequiredError({
    error: cause,
    errorCode: session.errorCode,
    errorUserAction: session.errorUserAction,
    runner: session.runner,
    node: session.executionNodeId,
    profileId: session.profileId,
    detail: session.error,
  });
  if (authError) return authError;
  const diagnostic = formatTerminalDiagnostics(session.stderrTail);
  const message =
    session.error ??
    (diagnostic
      ? `Native reviewer stopped without a valid terminal signal (${diagnostic})`
      : 'Native reviewer stopped without a valid terminal signal');
  return new ReviewerExitedError(message, { cause });
}

/** An uncertain dispatch becomes an exit only after an ownership-checked stop observation. */
export async function nativeReviewerFailure(
  error: unknown,
  readSnapshot: () => Promise<NativeSessionReadResult>,
): Promise<unknown> {
  if (!(error instanceof NativeWorkerOperationUncertainError)) return error;
  let snapshot: NativeSessionReadResult;
  try {
    snapshot = await readSnapshot();
  } catch (observationError) {
    return new NativeWorkerOperationUncertainError(
      error.operation,
      error.message,
      new AggregateError([error, observationError], 'Native reviewer launch observation failed'),
    );
  }
  return reviewerExitForNativeSnapshot(snapshot, error) ?? error;
}

/** The launch or delivery outcome is unknown, so the reviewer may still be running. */
export function findUncertainReviewerOperation(
  error: unknown,
  seen: Set<unknown> = new Set(),
): NativeWorkerOperationUncertainError | PromptDeliveryUncertainError | undefined {
  if (!error || typeof error !== 'object' || seen.has(error)) return undefined;
  seen.add(error);
  if (
    error instanceof NativeWorkerOperationUncertainError ||
    error instanceof PromptDeliveryUncertainError
  )
    return error;
  // A confirmed ReviewerExitedError (for example from nativeReviewerFailure() after
  // an ownership-checked stop observation) is authoritative; do not unwrap its
  // diagnostic uncertainty cause back into an unresolved operation.
  if (error instanceof ReviewerExitedError) return undefined;
  if (error instanceof AggregateError) {
    let fallback: NativeWorkerOperationUncertainError | PromptDeliveryUncertainError | undefined;
    for (const entry of error.errors) {
      const found = findUncertainReviewerOperation(entry, seen);
      if (found instanceof NativeWorkerOperationUncertainError && found.operation === 'stop') {
        return found;
      }
      fallback ??= found;
    }
    if (fallback) return fallback;
  }
  if ('cause' in error && error.cause !== undefined) {
    return findUncertainReviewerOperation(error.cause, seen);
  }
  return undefined;
}

/** The launch or delivery outcome is unknown, so the reviewer may still be running. */
export function isUncertainReviewerOperation(error: unknown): boolean {
  return findUncertainReviewerOperation(error) !== undefined;
}

export function isTerminalReviewArtifactError(
  error: unknown,
): error is TerminalReviewArtifactError {
  return error instanceof TerminalReviewArtifactError;
}

/** A provider capacity refusal has no review verdict; the operator can request it again. */
export function isReviewerCapacityError(error: unknown): boolean {
  return error instanceof Error && /\bselected model is at capacity\b/iu.test(error.message);
}

const RECOVERABLE_SNAPSHOT_NODE_LINK_CODES = new Set([
  'RESULT_EXPIRED',
  'NODE_LINK_NOT_READY',
  'CAPACITY',
  'BACKPRESSURE',
  'STREAM_BACKPRESSURE',
  'STREAM_GAP',
  'SOURCE_REPLACED',
  'STALE_AUTHORITY',
  'STALE_SOCKET',
  'OUTCOME_UNKNOWN',
  'COMMAND_EXPIRED',
]);

// Outside explicitly read-only snapshot capture, only strictly pre-admission refusals
// are safe to hold for replay with a new run generation. Codes like OUTCOME_UNKNOWN
// can reflect an in-flight or executed staging write whose command fence must be reconciled.
const RECOVERABLE_PRE_ADMISSION_NODE_LINK_CODES = new Set([
  'NODE_LINK_NOT_READY',
  'CAPACITY',
  'BACKPRESSURE',
]);

const RECOVERABLE_SNAPSHOT_MISSING_REASONS = new Set(['slot-exec-error']);

/**
 * A transient infrastructure or snapshot-capture error during review has no verdict
 * and did not invalidate the worker's committed branch; hold the run for replay instead
 * of failing and tearing down the slot.
 */
export function isRecoverableReviewInfrastructureError(
  error: unknown,
  seen: Set<unknown> = new Set(),
): boolean {
  if (!error || typeof error !== 'object' || seen.has(error)) return false;
  // Structured delivery/launch uncertainty (even when combined with cleanup errors in an
  // AggregateError) must route through the reconciling handler rather than review-failed.
  if (findUncertainReviewerOperation(error)) return false;
  return matchesRecoverableReviewInfrastructureError(error, seen);
}

function matchesRecoverableReviewInfrastructureError(error: unknown, seen: Set<unknown>): boolean {
  if (!error || typeof error !== 'object' || seen.has(error)) return false;
  seen.add(error);
  // A confirmed ReviewerExitedError is authoritative; do not descend into its
  // diagnostic transport/uncertainty cause (provider capacity holds use
  // isReviewerCapacityError instead).
  if (error instanceof ReviewerExitedError) return false;
  if (error instanceof ReviewSnapshotUnavailableError) {
    if (!error.missingReason || !RECOVERABLE_SNAPSHOT_MISSING_REASONS.has(error.missingReason)) {
      return false;
    }
    // Read-only snapshot capture has no side effects, so any transport failure or
    // transient/unknown node-link outcome during snapshot capture is safe to hold for replay.
    if (error.cause instanceof NodeTransportUnavailableError) return true;
    if (
      error.cause instanceof NodeLinkFailure &&
      RECOVERABLE_SNAPSHOT_NODE_LINK_CODES.has(error.cause.code)
    ) {
      return true;
    }
    return error.cause !== undefined
      ? matchesRecoverableReviewInfrastructureError(error.cause, seen)
      : false;
  }
  if (error instanceof NodeLinkFailure) {
    if (RECOVERABLE_PRE_ADMISSION_NODE_LINK_CODES.has(error.code)) return true;
    if (error.details?.admitted === false && RECOVERABLE_SNAPSHOT_NODE_LINK_CODES.has(error.code)) {
      return true;
    }
    return false;
  }
  // Outside an explicit read-only ReviewSnapshotUnavailableError, only a transport
  // refusal that proves zero command dispatch (admitted === false) is safe to hold
  // for replay. Post-dispatch timeouts (NodeRpcTimeoutError), disconnects, and
  // NodeExecUnconfirmedError may leave an in-flight review mutation running.
  if (error instanceof NodeExecUnconfirmedError) return false;
  if (error instanceof NodeTransportUnavailableError) return error.admitted === false;
  if (error instanceof AggregateError) {
    // finishReviewCleanup and native-review-agent attach the authoritative primary
    // review failure as `cause` and add secondary cleanup/restore errors as sibling
    // entries. Classify only the primary cause when present so a secondary cleanup
    // transport error cannot reclassify a definitive reviewer exit as retryable.
    if ('cause' in error && error.cause !== undefined) {
      return matchesRecoverableReviewInfrastructureError(error.cause, seen);
    }
    return error.errors.some((entry) => matchesRecoverableReviewInfrastructureError(entry, seen));
  }
  if ('cause' in error && error.cause !== undefined) {
    return matchesRecoverableReviewInfrastructureError(error.cause, seen);
  }
  return false;
}

export function isSuccessfulTerminalReviewSignal(
  signal: { status: string } | null | undefined,
): boolean {
  return signal?.status === 'complete' || signal?.status === 'done';
}

export function terminalReviewArtifactErrorForCompletion(
  reviewerContextId: string,
  terminalInvalidReason: string | undefined,
): TerminalReviewArtifactError | undefined {
  if (!terminalInvalidReason) return undefined;
  return new TerminalReviewArtifactError(
    `Reviewer ${reviewerContextId} completed with an invalid result artifact: ${terminalInvalidReason}`,
  );
}
import path from 'node:path';

import { formatTerminalDiagnostics } from '@farmslot/agent-runtime/native/auth-error';
import {
  type NativeSessionReadResult,
  NodeLinkFailure,
  type ReviewAttempt,
  type ReviewStatus,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { NodeExecUnconfirmedError, NodeTransportUnavailableError } from '../fleet/node-rpc.js';
import { classifyRunnerAuthRequiredError } from '../runners/native/auth-preflight.js';
import { NativeWorkerOperationUncertainError } from '../runners/native/worker-error.js';
import { PromptDeliveryUncertainError } from '../runners/registry.js';

/** The structured reviewer result that a gateway-accepted fix extends without a new turn. */
export function acceptedReviewFixPredecessor(review: ReviewStatus): ReviewAttempt | undefined {
  const fix = review.attempts?.at(-1);
  const prior = review.attempts?.at(-2);
  const snapshot = review.reviewSnapshot;
  const priorSnapshot = prior?.reviewSnapshot;
  return review.verdict === 'pass' &&
    review.unresolvedCount === 0 &&
    fix?.verdict === 'pass' &&
    fix.unresolvedCount === 0 &&
    !fix.session &&
    fix.timeline?.some((segment) => segment.kind === 'worker-fix' && segment.verdict === 'pass') &&
    fix.fixDelta?.source === 'local-git' &&
    snapshot?.source === 'local-git' &&
    priorSnapshot?.source === 'local-git' &&
    fix.fixDelta.fixBaseSha === priorSnapshot.headSha &&
    fix.fixDelta.fixHeadSha === snapshot.headSha &&
    priorSnapshot.baseRef === snapshot.baseRef &&
    priorSnapshot.baseSha === snapshot.baseSha
    ? prior
    : undefined;
}

/** The artifact and its policy context must select the same retained completion. */
export function reviewResultAttempt(
  review: Pick<ReviewStatus, 'attempts' | 'completedAt'>,
): ReviewAttempt | undefined {
  return (
    (review.completedAt
      ? review.attempts
          ?.slice()
          .reverse()
          .find((entry) => entry.completedAt === review.completedAt)
      : undefined) ?? review.attempts?.at(-1)
  );
}

/** Read the attempt whose verdict is projected; a later blocked fix is audit history. */
export function reviewResultArtifactPath(
  review: Pick<ReviewStatus, 'attempts' | 'artifactPaths' | 'completedAt'>,
): string | undefined {
  return (reviewResultAttempt(review)?.artifactPaths ?? review.artifactPaths)
    ?.slice()
    .reverse()
    .find(
      (entry) =>
        entry.startsWith('artifacts/') &&
        !entry.split('/').includes('..') &&
        path.posix.basename(entry) === 'review-result.json',
    );
}
