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

/**
 * Structured exit error for a reviewer that failed during launch/startup before
 * starting its review turn. Extends {@link ReviewerExitedError} so confirmed-exit
 * invariants stay intact while letting orchestration hold the run in `review-failed`
 * without relying on free-form message matching.
 */
export class ReviewerStartupError extends ReviewerExitedError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ReviewerStartupError';
  }
}

/**
 * Structured error for a retryable provider, proxy, or missing-credential failure
 * observed on a native reviewer command (including after `turn.started`), such as
 * HTTP 429/502/503/504, provider cooling down / unavailable, or missing env keys.
 * Constructed strictly at the native command-failure boundary so completed review
 * finding prose (such as `ResultDecisionHoldError`) can never be misclassified.
 */
export class ReviewerProviderFailureError extends ReviewerExitedError {
  readonly code?: string;
  readonly httpStatusCode?: number;

  constructor(
    message: string,
    options?: ErrorOptions & { code?: string; httpStatusCode?: number },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ReviewerProviderFailureError';
    if (options?.code) this.code = options.code;
    if (options?.httpStatusCode !== undefined) this.httpStatusCode = options.httpStatusCode;
  }
}

const RETRYABLE_PROVIDER_HTTP_STATUS_CODES = new Set([401, 403, 408, 429, 500, 502, 503, 504, 529]);

const RETRYABLE_PROVIDER_ERROR_CODES = new Set([
  'usageLimitExceeded',
  'httpConnectionFailed',
  'responseStreamDisconnected',
  'responseTooManyFailedAttempts',
  'unauthorized',
  'internalServerError',
  'serverOverloaded',
  'rateLimitExceeded',
  'serviceUnavailable',
  'overloaded_error',
  'rate_limit_error',
  'api_error',
  'service_unavailable',
  'authentication_error',
  'authentication_failed',
  'rate_limit',
  'server_error',
  'overloaded',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES.runnerAuthRequired,
  String(ACP_AUTH_REQUIRED_CODE),
]);

function extractRetryableProviderMetadata(
  value: unknown,
  seen: Set<unknown> = new Set(),
  depth = 0,
): { code?: string; httpStatusCode?: number } | undefined {
  if (!value || typeof value !== 'object' || seen.has(value) || depth > 5) return undefined;
  seen.add(value);
  const record = value as Record<string, unknown>;

  for (const key of ['httpStatusCode', 'statusCode', 'status'] as const) {
    const raw = record[key];
    if (typeof raw === 'number' && RETRYABLE_PROVIDER_HTTP_STATUS_CODES.has(raw)) {
      return { httpStatusCode: raw };
    }
  }

  for (const key of ['codexErrorInfo', 'code', 'errorCode', 'type'] as const) {
    const raw = record[key];
    if (raw === ACP_AUTH_REQUIRED_CODE) {
      return { code: String(ACP_AUTH_REQUIRED_CODE) };
    }
    if (typeof raw === 'string' && RETRYABLE_PROVIDER_ERROR_CODES.has(raw)) {
      return { code: raw };
    }
    if (raw && typeof raw === 'object') {
      for (const nestedKey of Object.keys(raw as Record<string, unknown>)) {
        if (RETRYABLE_PROVIDER_ERROR_CODES.has(nestedKey)) {
          const nested = extractRetryableProviderMetadata(
            (raw as Record<string, unknown>)[nestedKey],
            seen,
            depth + 1,
          );
          return {
            code: nestedKey,
            ...(nested?.httpStatusCode ? { httpStatusCode: nested.httpStatusCode } : {}),
          };
        }
      }
      const nested = extractRetryableProviderMetadata(raw, seen, depth + 1);
      if (nested) return nested;
    }
  }

  for (const nestedKey of ['error', 'cause', 'data', 'details'] as const) {
    if (record[nestedKey] !== undefined) {
      const nested = extractRetryableProviderMetadata(record[nestedKey], seen, depth + 1);
      if (nested) return nested;
    }
  }
  if (Array.isArray(record.errors)) {
    for (const entry of record.errors) {
      const nested = extractRetryableProviderMetadata(entry, seen, depth + 1);
      if (nested) return nested;
    }
  }
  return undefined;
}

/**
 * Classify a native reviewer command/session failure (including mid-turn after
 * `turn.started`) into a structured {@link ReviewerProviderFailureError} strictly
 * from structured runner error fields (`httpStatusCode`/`statusCode`/`status`,
 * `codexErrorInfo`/`code`/`errorCode`/`type` excluding policy refusals, or
 * `RUNNER_AUTH_REQUIRED`/ACP `-32000`) — never from free-form error or stderr prose.
 */
export function classifyNativeReviewerProviderFailure(
  failure: Error | undefined,
  snapshot: NativeSessionReadResult,
): ReviewerProviderFailureError | undefined {
  const metadata =
    extractRetryableProviderMetadata(failure?.cause) ??
    extractRetryableProviderMetadata(failure) ??
    (snapshot.session.errorCode
      ? extractRetryableProviderMetadata({ errorCode: snapshot.session.errorCode })
      : undefined);
  if (!metadata) return undefined;
  const candidateMessage =
    failure?.message?.trim() ||
    snapshot.session.error?.trim() ||
    formatTerminalDiagnostics(snapshot.session.stderrTail) ||
    '';
  return new ReviewerProviderFailureError(
    candidateMessage || 'Native reviewer failed with a retryable provider error',
    { cause: failure, ...metadata },
  );
}

/**
 * Shared classifier for a failed native reviewer command or stopped session,
 * used by both the live review monitor and completion re-ask paths.
 */
export function classifyNativeReviewerCommandFailure(
  failure: Error | undefined,
  snapshot: NativeSessionReadResult,
  options?: { startup?: boolean; fallbackMessage?: string },
): Error {
  const reason =
    options?.fallbackMessage ??
    snapshot.session.error ??
    'Native reviewer stopped without a valid terminal signal';
  const authOrExitError = reviewerExitForNativeSnapshot(snapshot, failure, {
    startup: options?.startup,
    fallbackMessage: options?.fallbackMessage,
  });
  if (authOrExitError instanceof GatewayMethodError) return authOrExitError;
  if (authOrExitError instanceof ReviewerStartupError) return authOrExitError;
  const providerError = classifyNativeReviewerProviderFailure(failure, snapshot);
  if (providerError) return providerError;
  if (authOrExitError) return authOrExitError;
  if (options?.startup) {
    return new ReviewerStartupError(failure?.message ?? reason, { cause: failure });
  }
  return failure ?? new Error(reason);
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
  options?: { startup?: boolean; fallbackMessage?: string },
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
  const fallback =
    options?.fallbackMessage ?? 'Native reviewer stopped without a valid terminal signal';
  const message = session.error ?? (diagnostic ? `${fallback} (${diagnostic})` : fallback);
  return options?.startup
    ? new ReviewerStartupError(message, { cause })
    : new ReviewerExitedError(message, { cause });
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
  const startup = error.operation === 'launch' || error.operation === 'delivery';
  return reviewerExitForNativeSnapshot(snapshot, error, { startup }) ?? error;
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
  'RESOURCE_BUSY',
  'BACKPRESSURE',
  'STREAM_BACKPRESSURE',
  'STREAM_GAP',
  'SOURCE_REPLACED',
  'STALE_AUTHORITY',
  'STALE_SOCKET',
  'OUTCOME_UNKNOWN',
  'COMMAND_EXPIRED',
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
  // Outside an explicit read-only ReviewSnapshotUnavailableError, only a NodeLinkFailure
  // with explicit pre-admission provenance (details.admitted === false) proves the mutation
  // was never dispatched; a bare code like NODE_LINK_NOT_READY can come from a post-dispatch
  // receipt lookup and must stay unconfirmed.
  if (error instanceof NodeLinkFailure) {
    return (
      error.details?.admitted === false && RECOVERABLE_SNAPSHOT_NODE_LINK_CODES.has(error.code)
    );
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

const RECOVERABLE_REVIEW_LAUNCH_GATE_CODES = new Set<string>([
  PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES.launchRejected,
  PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES.gitProbeFailed,
  PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES.runnerAuthRequired,
]);

/**
 * A structured reviewer startup, auth, or launch-gate failure during the review
 * step did not invalidate the worker's committed implementation. Hold the run in
 * `review-failed` (retaining its slot) so the operator can fix the environment or
 * provider and retry review in one click instead of failing the run and tearing
 * down the slot.
 *
 * Classification is strictly structural (typed errors and protocol codes) — never
 * regex-matched against arbitrary error text so completed review finding prose
 * (such as `ResultDecisionHoldError`) can never be hijacked.
 *
 * Snapshot capture errors and node-link/transport admission errors remain
 * strictly governed by {@link isRecoverableReviewInfrastructureError}, and
 * uncertain native operations remain routed to `reconciling`.
 */
export function isRecoverableReviewStartupError(
  error: unknown,
  seen: Set<unknown> = new Set(),
): boolean {
  if (!error || typeof error !== 'object' || seen.has(error)) return false;
  if (findUncertainReviewerOperation(error)) return false;
  return matchesRecoverableReviewStartupError(error, seen);
}

function matchesRecoverableReviewStartupError(error: unknown, seen: Set<unknown>): boolean {
  if (!error || typeof error !== 'object' || seen.has(error)) return false;
  seen.add(error);
  if (
    error instanceof ReviewSnapshotUnavailableError ||
    error instanceof TerminalReviewArtifactError ||
    error instanceof NodeLinkFailure ||
    error instanceof NodeExecUnconfirmedError ||
    error instanceof NodeTransportUnavailableError ||
    (error instanceof Error && error.name === 'ResultDecisionHoldError')
  ) {
    return false;
  }
  if (error instanceof ReviewerStartupError || error instanceof ReviewerProviderFailureError) {
    return true;
  }
  if (isNativeRunnerAuthError(error)) return true;
  if (error instanceof GatewayMethodError && RECOVERABLE_REVIEW_LAUNCH_GATE_CODES.has(error.code)) {
    return true;
  }
  if (
    error instanceof Error &&
    'code' in error &&
    (error as { code?: unknown }).code === ACP_AUTH_REQUIRED_CODE
  ) {
    return true;
  }
  if (error instanceof AggregateError) {
    if ('cause' in error && error.cause !== undefined) {
      return matchesRecoverableReviewStartupError(error.cause, seen);
    }
    return error.errors.some((entry) => matchesRecoverableReviewStartupError(entry, seen));
  }
  if (error instanceof ReviewerExitedError) return false;
  if (
    error instanceof Error &&
    'cause' in error &&
    error.cause !== undefined &&
    !(error.cause instanceof NativeWorkerOperationUncertainError) &&
    !(error.cause instanceof PromptDeliveryUncertainError)
  ) {
    return matchesRecoverableReviewStartupError(error.cause, seen);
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

import {
  ACP_AUTH_REQUIRED_CODE,
  formatTerminalDiagnostics,
  isNativeRunnerAuthError,
} from '@farmslot/agent-runtime/native/auth-error';
import {
  type NativeSessionReadResult,
  NodeLinkFailure,
  PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES,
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
