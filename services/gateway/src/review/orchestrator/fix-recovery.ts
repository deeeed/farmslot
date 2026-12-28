import {
  type AgentContext,
  type ReviewMode,
  type ReviewValidationDepth,
  type Run,
} from '@farmslot/protocol';
import { resolveReviewMode } from '@farmslot/review-dispatch';

import { fixContextStatusForSignal } from '../../agents/contexts.js';
import { recordedFixRetryCount } from '../../run-engine/review-fix-wait.js';
import { getRun } from '../../runs/store.js';
import {
  restoreWorkerChecklistTargetFromSlot,
  REVIEW_FIX_CHECKLIST_TARGET,
  slotTaskRelPath,
} from '../../tasks/checklist-target.js';
import { finishReviewCleanup } from '../cleanup.js';
import {
  assertNativeReviewOperationCurrent,
  nativeReviewOperationIsCurrent,
  withNativeReviewMutation,
} from '../native-review-operation.js';
import { debugReviewLog } from '../snapshots.js';

import { reReviewRecoveredFix } from './fix-recovery-rereview.js';
import { loadRecoveredFixState, type RecoveredFixState } from './fix-recovery-state.js';
import {
  findRecoverableFixContext,
  matchingRecoveredFixSignal,
  reconcileAndAwaitRecoveredFixSignal,
  settleRecoveredFixContext,
} from './fix-recovery-wait.js';
import { readOptionalReviewFixSignal } from './fix-signals.js';
import { blockedFixPassReopened } from './policy.js';
import { runReviewRetryLoop } from './retry-loop.js';
import {
  type AdoptedFixTurn,
  type ReservedFixPass,
  type ReviewResult,
  setReviewProgressDetail,
  type SlotVars,
} from './types.js';

export interface RecoverReviewFixPassOpts {
  vars: SlotVars;
  taskDir: string;
  slotId: string;
  runId: string;
  start: number;
  reviewRunner: string;
  model: string;
  effort?: string | null;
  workerRunner: string;
  maxRetries: number;
  reviewTimeoutMs: number;
  validationDepth: ReviewValidationDepth;
  artifactScope?: string | null;
  mode?: ReviewMode;
  /** The lineage the review runs; the pipeline review has no gate row to name it yet. */
  reviewId?: string | null;
  findingsArtifactScope?: string | null;
  /** A Send back pass whose persisted charge this recovered fix spends. */
  reservedFixPass?: ReservedFixPass & { retryCount: number };
  /** The only turn this recovery may continue; it is never delivered again. */
  adoptFixTurn?: AdoptedFixTurn;
  setProgressDetail?: (runId: string, detail: string) => void;
}

interface ResolvedRecoveryOpts extends RecoverReviewFixPassOpts {
  mode: ReviewMode;
  setProgressDetail: (runId: string, detail: string) => void;
  recoveredRetryCount: number;
  recoveryGeneration: number;
  run: Run | undefined;
  fixContext: AgentContext;
  fixSendMayBeExecuting: () => boolean;
  findingsArtifactScope: string | null | undefined;
  reviewId: string | null | undefined;
  artifactScope: string | null | undefined;
  effort: string | null | undefined;
}

async function handleRecoveredFixTimeout(
  opts: ResolvedRecoveryOpts,
  state: RecoveredFixState,
  expiredAttemptId: string | undefined,
): Promise<ReviewResult | null> {
  debugReviewLog(
    `[review] run ${opts.runId.slice(0, 8)} — timeout waiting for recovered worker fix`,
  );
  const settledFailed =
    (expiredAttemptId || opts.adoptFixTurn) &&
    (await settleRecoveredFixContext({
      runId: opts.runId,
      fixContext: opts.fixContext,
      findingsArtifactScope: opts.findingsArtifactScope,
      status: 'failed',
      expectedAttemptId: expiredAttemptId,
    }));
  if (!settledFailed) return null;
  // Keep the path-scoped watch alive for a same-run successor attempt. A running
  // signal can adopt a new opaque attempt immediately after the settlement CAS;
  // role-scoped teardown here would then remove the successor's observability.
  // No round is left: the findings went to a worker that never answered.
  if (opts.recoveredRetryCount >= opts.maxRetries) {
    return {
      verdict: 'issues',
      issues: state.issues,
      validationDepth: opts.validationDepth,
      retryCount: opts.recoveredRetryCount,
      maxRetries: opts.maxRetries,
      feedbackSent: true,
      attempts: state.recordedAttempts ?? [
        {
          mode: opts.mode,
          loopNumber: state.reviewedLoop,
          verdict: 'issues',
          unresolvedCount: state.issues.length,
          validationDepth: opts.validationDepth,
        },
      ],
      durationMs: Date.now() - opts.start,
    };
  }
  return await runReviewRetryLoop({
    vars: opts.vars,
    taskDir: opts.taskDir,
    slotId: opts.slotId,
    runId: opts.runId,
    start: opts.start,
    workerRunner: opts.workerRunner,
    reviewRunner: opts.reviewRunner,
    model: opts.model,
    effort: opts.effort,
    maxRetries: opts.maxRetries,
    reviewTimeoutMs: opts.reviewTimeoutMs,
    reviewResult: state.priorResult,
    priorAttempts: state.recordedAttempts,
    retryCount: opts.recoveredRetryCount,
    validationDepth: opts.validationDepth,
    artifactScope: opts.artifactScope,
    mode: opts.mode,
    feedbackAlreadySent: true,
  });
}

async function executeRecoveredFixWorkflow(
  opts: ResolvedRecoveryOpts,
): Promise<ReviewResult | null> {
  const fixSignalPath = slotTaskRelPath(
    opts.vars,
    opts.taskDir,
    REVIEW_FIX_CHECKLIST_TARGET.signal,
  );
  const rawSignal = await readOptionalReviewFixSignal(opts.vars, fixSignalPath);
  let fixSignal = matchingRecoveredFixSignal(opts.runId, opts.fixContext, rawSignal);
  // A blocked pass is adopted only once its worker reopened and finished a newer attempt.
  // Otherwise recovery declines, as it did before blocked passes were recoverable.
  if (opts.fixContext.status === 'blocked' && !blockedFixPassReopened(opts.fixContext, fixSignal))
    return null;

  const state = await loadRecoveredFixState({ ...opts, fixSignal });
  if (!state) return null;
  debugReviewLog(
    `[review] run ${opts.runId.slice(0, 8)} — recovering review fix pass (${fixSignal ? 'signal-present' : 'waiting'})`,
  );
  opts.setProgressDetail(
    opts.runId,
    `Recovered reviewer findings; worker applying ${state.issues.length} fix(es)...`,
  );

  if (!fixSignal) {
    const waitOutcome = await reconcileAndAwaitRecoveredFixSignal({
      ...opts,
      fixSignalPath,
      rawSignal,
      reviewedLoop: state.reviewedLoop,
      issues: state.issues,
      priorResult: state.priorResult,
    });
    if (waitOutcome.outcome === 'early') return waitOutcome.result;
    if (waitOutcome.outcome === 'timeout') {
      return handleRecoveredFixTimeout(opts, state, waitOutcome.expiredAttemptId);
    }
    fixSignal = waitOutcome.fixSignal;
  }

  // The watcher can bind an attempt id after recovery starts. Use the terminal
  // signal's authoritative id instead of the entry-time context snapshot, or
  // the settlement CAS can discard a fix that actually completed.
  const terminalAttemptId = fixSignal.attemptId ?? opts.fixContext.signalAttemptId;
  // This pass's own terminal signal proves a reserved repair reached the worker.
  opts.reservedFixPass?.onDelivered?.();
  const settledTerminal = await settleRecoveredFixContext({
    runId: opts.runId,
    fixContext: opts.fixContext,
    findingsArtifactScope: opts.findingsArtifactScope,
    status: fixContextStatusForSignal(fixSignal.status),
    expectedAttemptId: terminalAttemptId,
    patch: { lastSignalAt: new Date().toISOString() },
  });
  if (!settledTerminal) return null;

  return await reReviewRecoveredFix({
    ...opts,
    effort: opts.effort,
    artifactScope: opts.artifactScope,
    fixSignal,
    state,
  });
}

export async function recoverReviewFixPass(
  opts: RecoverReviewFixPassOpts,
): Promise<ReviewResult | null> {
  assertNativeReviewOperationCurrent();
  const mode = opts.mode ?? resolveReviewMode();
  const setProgressDetail = opts.setProgressDetail ?? setReviewProgressDetail;
  const run = getRun(opts.runId);
  // A recovered pass keeps the loop's persisted count; it never rolls a reservation back.
  const recoveredRetryCount = Math.max(
    1,
    opts.adoptFixTurn?.retryCount ??
      opts.reservedFixPass?.retryCount ??
      recordedFixRetryCount(run) ??
      1,
  );
  const recoveryGeneration = run?.engineState?.generation ?? 0;
  const fixContext = findRecoverableFixContext(
    run,
    opts.taskDir,
    opts.findingsArtifactScope,
    mode,
    opts.reviewId,
  );
  // Never recover from REVIEW-FIX-SIGNAL.json alone. That file is reused by every
  // review loop in the task dir, so a completed prior loop can otherwise masquerade as the
  // fix pass for a new independent review and prevent feedback from reaching the worker.
  if (!fixContext) return null;
  if (opts.adoptFixTurn && opts.adoptFixTurn.contextId !== fixContext.id) return null;

  // A recorded send on a pass still working may be executing: its worker is not undelivered.
  const fixSendMayBeExecuting = () => {
    const current = getRun(opts.runId)?.agentContexts?.find(
      (context) => context.id === fixContext.id,
    );
    return current?.status === 'working' && Boolean(current.promptDeliveryStartedAt);
  };
  let recoveryFailure: unknown;
  try {
    return await executeRecoveredFixWorkflow({
      ...opts,
      mode,
      setProgressDetail,
      recoveredRetryCount,
      recoveryGeneration,
      run,
      fixContext,
      fixSendMayBeExecuting,
      findingsArtifactScope: opts.findingsArtifactScope,
      reviewId: opts.reviewId,
      artifactScope: opts.artifactScope,
      effort: opts.effort,
    });
  } catch (error) {
    recoveryFailure = error;
    throw error;
  } finally {
    const parentRun = getRun(opts.runId);
    await finishReviewCleanup(recoveryFailure, [
      async () => {
        // A worker that may be executing the fix keeps its mark helper on REVIEW-FIX.md.
        if (!nativeReviewOperationIsCurrent() || (recoveryFailure && fixSendMayBeExecuting()))
          return;
        await withNativeReviewMutation(() =>
          restoreWorkerChecklistTargetFromSlot(
            opts.vars,
            opts.taskDir,
            parentRun
              ? { flowType: parentRun.flowType, mode: parentRun.mode ?? undefined }
              : undefined,
          ),
        );
      },
    ]);
  }
}
