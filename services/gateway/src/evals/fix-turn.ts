// The one worker fix turn an eval trial can opt in to with `reviewMaxRetries: 1`. The judge's first
// verdict and the frozen first output stay as they are; what the turn leaves is recorded beside them.
import path from 'node:path';

import type {
  AgentContext,
  EvalBlindTrial,
  EvalFixTurn,
  EvalFixTurnRecord,
  Run,
  WorkerSignal,
} from '@farmslot/protocol';

import { loadSlotVars } from '../core/config.js';
import { withNativeReviewMutation } from '../review/native-review-operation.js';
import type { ReviewResult } from '../review/orchestrator.js';
import { blockedReviewAttempt } from '../review/orchestrator/fix-completion.js';
import { matchingRecoveredFixSignal } from '../review/orchestrator/fix-recovery-wait.js';
import { reviewFixWasDelivered } from '../review/orchestrator/fix-session.js';
import { readOptionalReviewFixSignal } from '../review/orchestrator/fix-signals.js';
import { sha256Text } from '../run-engine/diff-artifact-utils.js';
import { captureRunDiffSnapshot } from '../run-engine/diff-artifacts.js';
import { getRun, persistRunNow } from '../runs/store.js';
import { REVIEW_FIX_CHECKLIST_TARGET, slotTaskRelPath } from '../tasks/checklist-target.js';

import { stablePatchId } from './blind-inputs.js';
import { ownedEpoch, updateBlind, verifyBlindTrialGit } from './blind-trial.js';
import { FINAL_OUTPUT_DIFF_COPY, writeOutputDiff } from './output-diff-files.js';
import { usesEvalTrialCapsule } from './trial-policy.js';

export const EVAL_REVIEW_SCOPE = 'eval-first-output';
export const FIX_TURN_LOST = 'The worker fix turn did not finish; the first findings stand.';
export const FIX_TURN_BLOCKED = 'The worker blocked its fix; the first findings stand.';

/** The trial's fix pass once its send was recorded, whatever became of it. */
export function evalFixContext(run: Run): AgentContext | undefined {
  return run.agentContexts?.find(
    (context) => context.role === 'review-fix' && context.artifactScope === EVAL_REVIEW_SCOPE,
  );
}

/** The review step's result: the turn's verdict on top of the first judge attempt. */
function resultOfFixTurn(first: ReviewResult, turn: EvalFixTurnRecord): ReviewResult {
  const last = turn.attempts.at(-1);
  return {
    ...first,
    verdict: turn.verdict,
    issues:
      turn.verdict === 'pass'
        ? []
        : last?.verdict === 'issues' && last.issues?.length
          ? last.issues
          : first.issues,
    ...(turn.reason ? { reason: turn.reason } : {}),
    ...(last?.reviewSnapshot ? { reviewSnapshot: last.reviewSnapshot } : {}),
    attempts: turn.attempts,
    retryCount: turn.delivered ? 1 : 0,
    maxRetries: 1,
  };
}

/** How the worker itself ended its fix. Its signal file outlives the gateway. */
export async function endedFixSignal(
  run: Run,
  fix: AgentContext,
): Promise<WorkerSignal | undefined> {
  if (!run.slotId || !fix.taskFile) return undefined;
  const vars = await loadSlotVars(run.slotId);
  const taskDir = path.posix.dirname(fix.taskFile);
  const signalPath = slotTaskRelPath(vars, taskDir, REVIEW_FIX_CHECKLIST_TARGET.signal);
  const raw = await readOptionalReviewFixSignal(vars, signalPath);
  return matchingRecoveredFixSignal(run.id, fix, raw);
}

/** As without a restart, a re-review never clears the block of the worker it followed. */
export function keepWorkerBlock(reviewed: ReviewResult, reason = FIX_TURN_BLOCKED): ReviewResult {
  const attempts = [...(reviewed.attempts ?? [])];
  const last = attempts.pop();
  if (last) attempts.push(blockedReviewAttempt(last, reason));
  return { ...reviewed, verdict: 'blocked', reason, attempts };
}

/** The turn's re-review when a restart lost everything after its reviewer settled. */
async function settledReReview(run: Run, first: ReviewResult): Promise<ReviewResult | undefined> {
  const attempt = run.engineState?.evalExperiment?.blind?.fixReview;
  const settled = run.agentContexts?.some(
    (context) =>
      context.role === 'review' &&
      context.artifactScope === EVAL_REVIEW_SCOPE &&
      context.reviewLoopNumber === attempt?.loopNumber &&
      context.reviewResultValidatedAt,
  );
  if (!attempt || !settled) return undefined;
  const reviewed: ReviewResult = {
    ...first,
    verdict: attempt.verdict === 'pass' ? 'pass' : 'issues',
    issues: attempt.issues ?? [],
    attempts: [...(first.attempts ?? []), attempt],
  };
  const fix = evalFixContext(run);
  if (fix?.status !== 'blocked') return reviewed;
  return keepWorkerBlock(reviewed, (await endedFixSignal(run, fix))?.reason);
}

async function captureFinalOutput(
  run: Run,
  blind: EvalBlindTrial,
  packagePath: string,
): Promise<Pick<EvalFixTurn, 'finalOutput' | 'reason'>> {
  const epoch = await ownedEpoch(run);
  let reason: string | undefined;
  if (usesEvalTrialCapsule(blind)) {
    try {
      const attempt = await verifyBlindTrialGit(run);
      if (attempt) reason = `The fix turn attempted GitHub access: ${attempt}`;
    } catch (error) {
      // As at the first freeze: failed isolation is recorded; lost ownership still throws below.
      reason = (error as Error).message;
    }
  }
  const { diffText, ...diff } = await captureRunDiffSnapshot(run);
  await ownedEpoch(run, epoch);
  if (!diff.headSha || diff.baseSha !== blind.baseSha || diffText === undefined)
    return { reason: 'The final output could not be captured against the blind base.' };
  const diffPath = path.join(path.dirname(packagePath), 'final-output.diff');
  if (diff.artifactPath) diff.artifactPath = FINAL_OUTPUT_DIFF_COPY;
  await writeOutputDiff(run, diffPath, diffText, diff.artifactPath);
  return {
    reason,
    finalOutput: {
      headSha: diff.headSha,
      capturedAt: new Date().toISOString(),
      diffSha256: sha256Text(diffText),
      patchId: await stablePatchId(diffText),
      diff,
    },
  };
}

/** The fix context exists before its send, so a turn a restart lost needs proof of acceptance. */
function fixReachedWorker(run: Run, result: ReviewResult): boolean {
  const fix = evalFixContext(run);
  if (!fix) return false;
  if (reviewFixWasDelivered(fix)) return true;
  return !result.fixDeliveryFailure && result.reason !== FIX_TURN_LOST;
}

/**
 * Gives an opted-in trial its fix turn once the judge's first verdict is `issues`, records what it
 * left, and returns the review step's result. `runTurn` delivers the findings and re-reviews, or
 * continues a turn a restart interrupted. A recorded turn is returned as is.
 */
export async function runEvalFixTurn(
  runId: string,
  first: ReviewResult,
  runTurn: () => Promise<ReviewResult>,
): Promise<ReviewResult> {
  const before = getRun(runId);
  const link = before?.engineState?.evalExperiment;
  if (!before || !link?.reviewMaxRetries || !link.blind?.firstOutput) return first;
  if (first.verdict !== 'issues' || !first.issues?.length) return first;
  if (link.blind.fixTurn) return resultOfFixTurn(first, link.blind.fixTurn);

  const result = (await settledReReview(before, first)) ?? (await runTurn());
  const run = getRun(runId);
  const blind = run?.engineState?.evalExperiment?.blind;
  if (!run || !blind) throw new Error('Blind trial disappeared during its fix turn.');
  const attempts = result.attempts ?? first.attempts ?? [];
  // A blocked, lost or unreviewed fix leaves no new verdict: the first findings stand.
  const reviewed = attempts.length > 1 && !result.skipped && result.verdict !== 'blocked';
  const delivered = fixReachedWorker(run, result);
  const captured = delivered
    ? await captureFinalOutput(run, blind, link.packagePath)
    : { reason: 'The findings did not reach the worker.' };
  // A worker that took its fix and then disappeared did not miss a delivery.
  const lost = delivered && !reviewed && (result.fixDeliveryFailure || !result.reason);
  const ended = lost ? FIX_TURN_LOST : result.reason;
  const reason = [ended, captured.reason].filter(Boolean).join('; ');
  const turn: EvalFixTurnRecord = {
    completedAt: new Date().toISOString(),
    verdict: reviewed && result.verdict === 'pass' ? 'pass' : 'issues',
    ...(reason ? { reason } : {}),
    ...('finalOutput' in captured && captured.finalOutput
      ? { finalOutput: captured.finalOutput }
      : {}),
    attempts,
    delivered,
  };
  await withNativeReviewMutation(() => {
    const current = getRun(runId)?.engineState?.evalExperiment?.blind ?? blind;
    return persistRunNow(
      updateBlind(runId, { ...current, fixTurn: turn, fixReview: undefined }),
      'eval fix turn recorded',
    );
  });
  return resultOfFixTurn(first, turn);
}
