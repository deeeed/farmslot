import {
  isRecord,
  PipelineSteps,
  type ReviewAttempt,
  type ReviewDiffSnapshot,
  type ReviewFixDeltaSnapshot,
  type Run,
  type WorkerSignal,
} from '@farmslot/protocol';
import { resolveReviewMode } from '@farmslot/review-dispatch';

import { selectAgentContext } from '../../agents/contexts.js';
import { assertNativeReviewOperationCurrent } from '../native-review-operation.js';
import { type ReviewAgentResult } from '../review-agent.js';
import { type readReviewedInputs } from '../reviewed-inputs.js';

import { type ReviewRetryDeps } from './retry-deps.js';
import { type ReviewResult, type SlotVars } from './types.js';

type FixDeltaCapture = Awaited<ReturnType<ReviewRetryDeps['captureFixDelta']>>;
type ReviewedInputsSnapshot = Awaited<ReturnType<typeof readReviewedInputs>>;

/**
 * True only when the delta capture SUCCEEDED and found nothing. An
 * `unavailable` snapshot (missing fix base, git failure, oversized diff, slot
 * exec error) means "unknown", not "empty" — a blocked worker whose delta could
 * not be read may still have changed files, so it must go through the re-review
 * rather than short-circuit as if it had touched nothing.
 */
export function fixDeltaIsKnownEmpty(snapshot: ReviewFixDeltaSnapshot): boolean {
  if (snapshot.source !== 'local-git' || !snapshot.diffStat) return false;
  return snapshot.diffStat.files === 0 && (snapshot.untrackedFiles?.length ?? 0) === 0;
}

export function stopReviewFixAtGate(
  result: ReviewAgentResult,
  attempts: ReviewAttempt[],
  fixDelta: FixDeltaCapture,
  reason: string,
  retryCount: number,
  maxRetries: number,
  start: number,
): ReviewResult {
  const retainedAttempts = attempts.map((attempt, index) =>
    index === attempts.length - 1
      ? {
          ...attempt,
          reason,
          fixDelta: fixDelta.snapshot,
          artifactPaths: [
            ...new Set([...(attempt.artifactPaths ?? []), ...fixDelta.artifactPaths]),
          ],
        }
      : attempt,
  );
  return {
    ...result,
    reason,
    fixDelta: fixDelta.snapshot,
    attempts: retainedAttempts,
    timeline: retainedAttempts.flatMap((attempt) => attempt.timeline ?? []),
    retryCount,
    maxRetries,
    feedbackSent: true,
    recoveryContinuationPending: false,
    durationMs: Date.now() - start,
  };
}

function matchesUnchangedReviewFixInputs(
  run: Run | undefined,
  after: ReviewedInputsSnapshot | null,
): boolean {
  // Approval ignores review text artifacts, but fixes to them need a real re-review.
  // Both review and attempt-bound fix inputs must match, including edits during review.
  const beforeFixInputs = run?.engineState?.reviewFixInputsAtLaunch;
  if (!run || !beforeFixInputs || !run.engineState?.reviewFullInputsAtLaunch) return false;
  if (after?.fixFingerprint !== run.engineState.reviewFullInputsAtLaunch) return false;
  const fixContextAttempt = selectAgentContext(run, { role: 'review-fix' })?.reviewFixAttempt;
  return (
    beforeFixInputs.attempt === run.engineState.reviewFixAttempt &&
    beforeFixInputs.attempt === fixContextAttempt &&
    after.fixFingerprint === beforeFixInputs.fingerprint
  );
}

function isEligibleForSmallFixAcceptance(
  result: ReviewAgentResult,
  fixDelta: FixDeltaCapture,
  noSourceChanges: boolean,
  run: Run | undefined,
): boolean {
  // An eval trial records a judge's verdict, never the gateway's acceptance of a small fix.
  if (run?.engineState?.evalExperiment) return false;
  const prior = result.reviewSnapshot;
  const delta = fixDelta.snapshot;
  // An open blocker or major, or a finding without a severity, needs a reviewer's verdict.
  if (!result.issues.every((issue) => issue.severity === 'minor' || issue.severity === 'nit'))
    return false;
  if (fixDelta.sourceLinesChanged === undefined || fixDelta.sourceLinesChanged > 50) return false;
  if (!prior?.baseSha || prior.headSha !== delta.fixBaseSha || !delta.fixHeadSha) return false;
  return noSourceChanges || delta.fixHeadSha !== delta.fixBaseSha;
}

function buildAcceptedSmallFixAttempt(
  result: ReviewAgentResult,
  attempts: ReviewAttempt[],
  fixDelta: FixDeltaCapture,
  snapshot: ReviewDiffSnapshot,
  signal: WorkerSignal,
): ReviewAttempt {
  const completedAt = fixDelta.snapshot.capturedAt;
  const loopNumber = (attempts.at(-1)?.loopNumber ?? 0) + 1;
  // This is gateway acceptance of the worker fix, not a provider review or a round admission.
  return {
    mode: resolveReviewMode({ explicitMode: result.mode }),
    loopNumber,
    verdict: 'pass',
    unresolvedCount: 0,
    issues: [],
    validationDepth: result.validationDepth,
    reviewSnapshot: snapshot,
    completedAt,
    timeline: [
      {
        kind: 'worker-fix',
        loopNumber,
        startedAt: signal.timestamp,
        completedAt,
        verdict: 'pass',
        unresolvedCount: 0,
        artifactPaths: fixDelta.artifactPaths,
      },
    ],
  };
}

export async function completeReviewFix(
  vars: SlotVars,
  runId: string,
  signal: WorkerSignal,
  result: ReviewAgentResult,
  attempts: ReviewAttempt[],
  fixDelta: FixDeltaCapture,
  retryCount: number,
  maxRetries: number,
  start: number,
  deps: ReviewRetryDeps,
): Promise<ReviewResult | undefined> {
  if (signal.status !== 'complete' || fixDelta.snapshot.source !== 'local-git') return undefined;
  const delta = fixDelta.snapshot;
  const noSourceChanges = fixDeltaIsKnownEmpty(delta);
  const prior = result.reviewSnapshot;
  // An empty current fix can follow changes made after this review's verdict.
  if (noSourceChanges && prior?.headSha && delta.fixHeadSha && prior.headSha !== delta.fixHeadSha)
    return undefined;
  const run = deps.getRun(runId);
  const before = run?.engineState?.reviewInputsAtLaunch;
  const after = noSourceChanges && run && before ? await deps.readFixedInputs(run) : null;
  const evidenceChanged = !!after && after.fingerprint !== before;
  if (noSourceChanges && delta.fixHeadSha === delta.fixBaseSha) {
    if (!before || !after) return undefined;
    if (!evidenceChanged) {
      if (!matchesUnchangedReviewFixInputs(run, after)) return undefined;
      return stopReviewFixAtGate(
        result,
        attempts,
        fixDelta,
        'Empty review fix; unchanged findings remain open at the gate.',
        retryCount,
        maxRetries,
        start,
      );
    }
  }
  if (!isEligibleForSmallFixAcceptance(result, fixDelta, noSourceChanges, run)) return undefined;
  const { snapshot } = await deps.captureFixedSnapshot(vars, {
    mode: 'cold',
    baseRef: prior?.baseRef ?? undefined,
    committedBaseSha: prior!.baseSha!,
    committedHeadSha: delta.fixHeadSha!,
  });
  if (snapshot.source !== 'local-git' || snapshot.headSha !== delta.fixHeadSha) return undefined;
  assertNativeReviewOperationCurrent();
  await deps.noteFixedInputs(runId);
  const acceptedFix = buildAcceptedSmallFixAttempt(result, attempts, fixDelta, snapshot, signal);
  return stopReviewFixAtGate(
    { ...result, verdict: 'pass', issues: [], reviewSnapshot: snapshot },
    [...attempts, acceptedFix],
    fixDelta,
    'Completed small review fix accepted without another reviewer verdict.',
    retryCount,
    maxRetries,
    start,
  );
}

/**
 * A worker that blocked mid-fix leaves an external blocker on the run even when
 * the re-review of its partial changes passes. `buildPublishGateReviewStatus`
 * and `materializeReviewArtifacts` both derive the published review
 * verdict from the FINAL attempt, so leaving a `pass` attempt here would let the
 * publication gate materialize a qualifying PASS while the run is blocked.
 * Stamp the block onto that attempt so the aggregate verdict stays authoritative.
 * A re-review that found issues keeps them: they are the findings Continue Fixing
 * delivers (ADR-063 Amendment 4), and they already keep the gate from passing.
 */
/** Why a partial fix ended blocked: the worker's reason, and the re-review's when it blocked too. */
export const partialBlockReason = (
  workerReason: string,
  rereview: { incompleteReason?: string },
): string =>
  rereview.incompleteReason
    ? `${workerReason}; re-review: ${rereview.incompleteReason}`
    : workerReason;

export function blockedReviewAttempt(attempt: ReviewAttempt, reason: string): ReviewAttempt {
  if (attempt.verdict === 'issues' && attempt.unresolvedCount > 0) return { ...attempt, reason };
  return { ...attempt, verdict: 'failed', reason };
}

export async function undeliveredReviewFixResult({
  result,
  reason,
  run,
  attempts,
  retryCount,
  maxRetries,
  start,
  readSnapshot,
}: {
  result: Partial<ReviewResult>;
  reason: string;
  run?: Run;
  attempts: ReviewAttempt[];
  retryCount: number;
  maxRetries: number;
  start: number;
  readSnapshot?: () => Promise<ReviewDiffSnapshot | undefined>;
}): Promise<ReviewResult> {
  const recorded = run?.steps.find((step) => step.name === PipelineSteps.REVIEW)?.outputs;
  const snapshot = recorded?.reviewSnapshot;
  let reviewSnapshot = result.reviewSnapshot;
  if (
    !reviewSnapshot &&
    (!recorded?.reviewId || !result.reviewId || recorded.reviewId === result.reviewId) &&
    isRecord(snapshot) &&
    typeof snapshot.capturedAt === 'string' &&
    (snapshot.source === 'local-git' ||
      snapshot.source === 'github-pr' ||
      snapshot.source === 'unavailable')
  )
    reviewSnapshot = { ...snapshot, capturedAt: snapshot.capturedAt, source: snapshot.source };
  reviewSnapshot ??= await readSnapshot?.();
  return {
    ...result,
    verdict: 'issues',
    reason: `fix-delivery-unavailable: ${reason}`,
    fixDeliveryFailure: reason,
    reviewSnapshot,
    attempts,
    retryCount,
    maxRetries,
    feedbackSent: false,
    recoveryContinuationPending: true,
    durationMs: Date.now() - start,
  };
}
