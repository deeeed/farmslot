// The worker fix turn an eval trial can opt in to with `reviewMaxRetries`: up to that many fix rounds,
// each re-reviewed by the same reviewer lineage. The judge's first verdict and the frozen first output
// stay as they are; what the turn leaves is recorded beside them.
import path from 'node:path';

import type {
  AgentContext,
  EvalBlindTrial,
  EvalFixTurn,
  EvalFixTurnRecord,
  ReviewIssue,
  Run,
} from '@farmslot/protocol';

import { upsertAgentContext } from '../agents/contexts.js';
import { loadProjectVars, loadSlotVars } from '../core/config.js';
import { readReviewFeedbackFiles } from '../host-services/review-slot-ops.js';
import { withNativeReviewMutation } from '../review/native-review-operation.js';
import type { ReviewResult } from '../review/orchestrator.js';
import { type AdoptedFixTurn, FixTurnNotAdoptedError } from '../review/orchestrator/types.js';
import { reviewFeedbackPathsForFix } from '../review/template-paths.js';
import { resolveWorkerTaskDir } from '../review/templates.js';
import { sha256Text } from '../run-engine/diff-artifact-utils.js';
import { captureRunDiffSnapshot } from '../run-engine/diff-artifacts.js';
import { recordedFixTurn } from '../run-engine/review-fix-wait.js';
import { getRun, persistRunNow } from '../runs/store.js';
import { slotTaskRelPath } from '../tasks/checklist-target.js';

import { stablePatchId } from './blind-inputs.js';
import { ownedEpoch, updateBlind, verifyBlindTrialGit } from './blind-trial.js';
import { FINAL_OUTPUT_DIFF_COPY, writeOutputDiff } from './output-diff-files.js';
import { usesEvalTrialCapsule } from './trial-policy.js';
import { mentionsReference } from './worker-isolation.js';

export const EVAL_REVIEW_SCOPE = 'eval-first-output';
export const FIX_TURN_LOST = 'The worker fix turn did not finish; the latest findings stand.';
export const FIX_TURN_INTERRUPTED =
  'A gateway restart or a failed review step interrupted the fix turn; the last completed round stands.';
const FIX_TURN_UNSENT = 'The findings did not reach the worker.';
export const FIX_TURN_SKIPPED =
  'The findings mention a reference or sibling checkout, so they were not sent to the worker; the latest findings stand.';

/** The trial's fix pass once its context exists. */
function evalFixContext(run: Run): AgentContext | undefined {
  return run.agentContexts?.find(
    (context) => context.role === 'review-fix' && context.artifactScope === EVAL_REVIEW_SCOPE,
  );
}

/** The review step's result: the turn's verdict and last reported findings on the first judge attempt. */
function resultOfFixTurn(first: ReviewResult, turn: EvalFixTurnRecord): ReviewResult {
  const last = turn.attempts.at(-1);
  // A blocked round leaves a `failed` attempt: the findings it did not resolve are the round's before.
  const open = turn.attempts.filter(({ verdict }) => verdict === 'issues').at(-1);
  const reviewSnapshot = last?.reviewSnapshot ?? open?.reviewSnapshot;
  return {
    ...first,
    verdict: turn.verdict,
    issues: turn.verdict === 'pass' ? [] : open?.issues?.length ? open.issues : first.issues,
    ...(turn.reason ? { reason: turn.reason } : {}),
    ...(reviewSnapshot ? { reviewSnapshot } : {}),
    attempts: turn.attempts,
    retryCount: turn.retryCount ?? (turn.delivered ? 1 : 0),
  };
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

async function saveBlind(runId: string, patch: Partial<EvalBlindTrial>, reason: string) {
  await withNativeReviewMutation(() => {
    const blind = getRun(runId)?.engineState?.evalExperiment?.blind;
    if (!blind) throw new Error('Blind trial disappeared during its fix turn.');
    return persistRunNow(updateBlind(runId, { ...blind, ...patch }), reason);
  });
}

async function recordFixTurn(
  runId: string,
  first: ReviewResult,
  outcome: Omit<EvalFixTurnRecord, 'completedAt'>,
): Promise<ReviewResult> {
  const turn = { completedAt: new Date().toISOString(), ...outcome };
  await saveBlind(runId, { fixTurn: turn, fixTurnRounds: undefined }, 'eval fix turn recorded');
  return resultOfFixTurn(first, turn);
}

/** The completed rounds stand: nothing the worker may have done since is captured or judged. */
const endWithCompletedRounds = (
  runId: string,
  first: ReviewResult,
  reason: string,
  rounds?: EvalBlindTrial['fixTurnRounds'],
) =>
  recordFixTurn(runId, first, {
    verdict: 'issues',
    reason,
    attempts: rounds?.attempts ?? first.attempts ?? [],
    delivered: Boolean(rounds?.retryCount),
    retryCount: rounds?.retryCount ?? 0,
  });

/** Fix rounds that reached the worker; a last round nobody saw accepted is not one of them. */
function deliveredRounds(run: Run, result: ReviewResult): number {
  if (!evalFixContext(run)) return 0;
  if (!result.fixDeliveryFailure) return Math.max(1, result.retryCount);
  return result.retryCount - (result.fixDeliveryUnconfirmed ? 1 : 0);
}

/** What the review loop's result says about the turn, and why it ended without a clean verdict. */
function turnOutcome(run: Run, first: ReviewResult, result: ReviewResult, maxRetries: number) {
  const attempts = result.attempts ?? first.attempts ?? [];
  const retryCount = deliveredRounds(run, result);
  // Sent findings that are still open were never re-reviewed: that round's fix was lost.
  const lost = attempts.length < 2 || (result.verdict === 'issues' && result.feedbackSent);
  // A blocked, lost or unreviewed fix leaves no new verdict: the latest findings stand.
  const reviewed = !lost && !result.skipped && result.verdict !== 'blocked';
  const verdict: EvalFixTurn['verdict'] = reviewed && result.verdict === 'pass' ? 'pass' : 'issues';
  let ended = result.reason;
  if (!ended && retryCount > 0 && !reviewed) ended = FIX_TURN_LOST;
  // Reviewed findings left over with rounds to spare: the worker could not be relaunched for them.
  if (!ended && reviewed && verdict === 'issues' && retryCount < maxRetries)
    ended = FIX_TURN_UNSENT;
  return { verdict, attempts, retryCount, ended };
}

/** Closes what the interrupted turn left open, so no later recovery or resume continues it. */
async function settleInterruptedContexts(run: Run): Promise<void> {
  const { stopSettledReviewer } = await import('../review/native-review-agent.js');
  for (const context of run.agentContexts ?? []) {
    const ofTurn =
      context.role === 'review-fix' ||
      (context.role === 'review' && (context.reviewLoopNumber ?? 1) > 1);
    if (!ofTurn || context.artifactScope !== EVAL_REVIEW_SCOPE) continue;
    if (!['launching', 'working', 'waiting'].includes(context.status)) continue;
    if (context.role === 'review') await stopSettledReviewer(run.id, context.id);
    await upsertAgentContext(run.id, context.role, { id: context.id, status: 'failed' });
  }
}

/**
 * The interrupted turn's open round, when its findings are known to have reached the worker: a
 * drained restart leaves it so. The recorded history replaces whatever the slot says now.
 */
function interruptedRound(
  run: Run,
  first: ReviewResult,
  rounds: EvalBlindTrial['fixTurnRounds'],
): AdoptedFixTurn | undefined {
  const turn = recordedFixTurn(run);
  const attempts = rounds?.attempts ?? first.attempts ?? [];
  // Rounds are saved before each later send, so the open round follows them by exactly one.
  return turn?.contextId === evalFixContext(run)?.id &&
    turn?.retryCount === (rounds?.retryCount ?? 0) + 1 &&
    attempts.at(-1)?.issues?.length
    ? { ...turn, attempts: [...attempts] }
    : undefined;
}

/** Whether anything the fix brief gives the worker, inline or as a file, names a reference. */
async function findingsMentionReference(
  run: Run,
  issues: readonly ReviewIssue[],
): Promise<boolean> {
  if (!run.slotId) throw new Error('Blind trial has no assigned slot.');
  const vars = await loadSlotVars(run.slotId);
  const { projectJson } = await loadProjectVars(run.project);
  const taskDir = await resolveWorkerTaskDir(vars, run.project, run.taskFile);
  if (!taskDir) throw new Error('Blind trial has no worker task directory.');
  const files = reviewFeedbackPathsForFix(run, taskDir);
  const feedback = await readReviewFeedbackFiles(
    vars,
    files.map((file) => slotTaskRelPath(vars, taskDir, file)),
  );
  const findings = issues.map(({ file, description }) => `${file}\n${description}`);
  return mentionsReference(
    [...findings, feedback].join('\n'),
    vars.remoteRepo,
    projectJson.reference_repos,
  );
}

/**
 * Runs before each fix round of a blind trial. Saves the rounds completed so far, which a restart or
 * failure during this one keeps, and returns why these findings may not be sent, if they may not.
 */
export async function admitEvalFixRound(
  runId: string,
  issues: readonly ReviewIssue[],
  completed: NonNullable<EvalBlindTrial['fixTurnRounds']>,
): Promise<string | undefined> {
  const run = getRun(runId);
  if (!run?.engineState?.evalExperiment?.blind) return undefined;
  // First, so that a failure from here on, unreadable feedback included, keeps them.
  if (completed.retryCount > 0)
    await saveBlind(
      runId,
      { fixTurnRounds: { ...completed, attempts: [...completed.attempts] } },
      'eval fix round completed',
    );
  return (await findingsMentionReference(run, issues)) ? FIX_TURN_SKIPPED : undefined;
}

/**
 * Gives an opted-in trial its fix rounds once the judge's first verdict is `issues`, records what
 * they left, and returns the review step's result. `runTurn` runs the review loop: it delivers each
 * round's findings and re-reviews until a pass or the trial's `reviewMaxRetries`. A recorded turn is
 * returned as is. One interrupted while its worker held an accepted fix resumes that wait, without
 * sending the round again; one interrupted anywhere else ends with its completed rounds.
 */
export async function runEvalFixTurn(
  runId: string,
  judged: ReviewResult,
  runTurn: (adopt?: AdoptedFixTurn) => Promise<ReviewResult>,
): Promise<ReviewResult> {
  const before = getRun(runId);
  const link = before?.engineState?.evalExperiment;
  if (!before || !link?.reviewMaxRetries || !link.blind?.firstOutput) return judged;
  const first = { ...judged, maxRetries: link.reviewMaxRetries };
  if (judged.verdict !== 'issues' || !judged.issues?.length) return first;
  if (link.blind.fixTurn) return resultOfFixTurn(first, link.blind.fixTurn);
  const endInterrupted = async () => {
    await settleInterruptedContexts(getRun(runId) ?? before);
    return endWithCompletedRounds(runId, first, FIX_TURN_INTERRUPTED, link.blind?.fixTurnRounds);
  };
  let result: ReviewResult;
  if (link.blind.fixTurnStartedAt) {
    const adopt = interruptedRound(before, first, link.blind.fixTurnRounds);
    if (!adopt) return endInterrupted();
    try {
      result = await runTurn(adopt);
    } catch (error) {
      // Expected: the open pass no longer matches its record, and nothing was sent.
      if (error instanceof FixTurnNotAdoptedError) return endInterrupted();
      throw error;
    }
  } else {
    if (await findingsMentionReference(before, judged.issues))
      return endWithCompletedRounds(runId, first, FIX_TURN_SKIPPED);
    await saveBlind(runId, { fixTurnStartedAt: new Date().toISOString() }, 'eval fix turn started');
    result = await runTurn();
  }
  const run = getRun(runId);
  const blind = run?.engineState?.evalExperiment?.blind;
  if (!run || !blind) throw new Error('Blind trial disappeared during its fix turn.');
  const { verdict, attempts, retryCount, ended } = turnOutcome(
    run,
    first,
    result,
    link.reviewMaxRetries,
  );
  const delivered = retryCount > 0;
  const captured: Pick<EvalFixTurn, 'finalOutput' | 'reason'> = delivered
    ? await captureFinalOutput(run, blind, link.packagePath)
    : { reason: FIX_TURN_UNSENT };
  const reason = [ended, captured.reason].filter(Boolean).join('; ');
  return recordFixTurn(runId, first, {
    verdict,
    ...(reason ? { reason } : {}),
    ...(captured.finalOutput ? { finalOutput: captured.finalOutput } : {}),
    attempts,
    delivered,
    retryCount,
  });
}
