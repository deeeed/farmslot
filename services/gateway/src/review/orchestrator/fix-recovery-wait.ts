import {
  type AgentContext,
  type ReviewIssue,
  type ReviewMode,
  type ReviewValidationDepth,
  type Run,
  type WorkerSignal,
} from '@farmslot/protocol';

import { upsertAgentContext } from '../../agents/contexts.js';
import { awaitReviewFixSignal } from '../../run-engine/review-fix-wait.js';
import { runSupersededSince } from '../../run-engine/run-generation.js';
import { getRunnerDefinition, normalizeRunner } from '../../runners/registry.js';
import { getRun, updateRun } from '../../runs/store.js';
import {
  REVIEW_FIX_CHECKLIST_TARGET,
  slotTaskRelPath,
  syncChecklistTargetForRole,
} from '../../tasks/checklist-target.js';
import { watchContext } from '../../tasks/watcher.js';
import {
  applyRunningWorkerSignalToContext,
  recoveredFixSignalMatches,
} from '../../tasks/worker-signal-context.js';
import { normalizeWorkerSignal, terminalWorkerSignalFromRaw } from '../../tasks/worker-signals.js';
import { finishReviewCleanup } from '../cleanup.js';
import {
  assertNativeReviewOperationCurrent,
  captureNativeReviewOperationCheck,
  withNativeReviewMutation,
} from '../native-review-operation.js';
import { startProgressWatcher } from '../progress.js';
import { type ReviewAgentResult } from '../review-agent.js';
import { debugReviewLog, readPersistedReviewSnapshot } from '../snapshots.js';

import { undeliveredReviewFixResult } from './fix-completion.js';
import {
  FIX_PROMPT_RECOVERY_DEPS,
  reconcileRecoveredFixPromptDelivery,
  resumeReviewFixPromptDelivery,
} from './fix-prompt-recovery.js';
import {
  readOptionalReviewFixSignal,
  reviewFixHasActivity,
  reviewFixTurnIsActive,
  waitForWorkerSignal,
} from './fix-signals.js';
import {
  canRecoverReviewFixPass,
  canSettleRecoveredFixContext,
  operatorReplayedSinceSend,
  reviewSessionForReplay,
} from './policy.js';
import {
  type AdoptedFixTurn,
  FEEDBACK_TIMEOUT_MS,
  type FixPromptDeliveryResult,
  resolveWorkerModel,
  REVIEW_FIX_DELIVERY_UNCONFIRMED,
  ReviewFixDeliveryError,
  type ReviewResult,
  type SlotVars,
} from './types.js';
import { relaunchWorkerForFix } from './worker-relaunch.js';

export type RecoveredFixWaitOutcome =
  | { outcome: 'signal'; fixSignal: WorkerSignal }
  | { outcome: 'timeout'; expiredAttemptId: string | undefined }
  | { outcome: 'early'; result: ReviewResult | null };

export function findRecoverableFixContext(
  run: Run | undefined,
  taskDir: string,
  findingsArtifactScope: string | null | undefined,
  mode: ReviewMode,
  reviewId: string | null | undefined,
): AgentContext | undefined {
  const recoverFailed =
    mode === 'warm' &&
    run?.agentContexts?.some(
      (context) => context.role === 'review-fix' && context.status === 'failed',
    ) &&
    reviewSessionForReplay(run, undefined, reviewId ?? undefined)?.reviewId === reviewId;
  return run?.agentContexts?.find((ctx) =>
    canRecoverReviewFixPass(ctx, taskDir, findingsArtifactScope, Boolean(recoverFailed)),
  );
}

export function matchingRecoveredFixSignal(
  runId: string,
  fixContext: AgentContext,
  raw: string | null,
): WorkerSignal | undefined {
  try {
    const signal = terminalWorkerSignalFromRaw(raw ?? '');
    if (!signal) return undefined;
    return recoveredFixSignalMatches(signal, fixContext) ? signal : undefined;
  } catch (err) {
    console.warn(
      `[review] ignoring invalid recovered review fix signal for ${runId.slice(0, 8)}: ${(err as Error).message}`,
    );
    return undefined;
  }
}

export async function settleRecoveredFixContext(opts: {
  runId: string;
  fixContext: AgentContext;
  findingsArtifactScope: string | null | undefined;
  status: 'complete' | 'failed' | 'blocked';
  expectedAttemptId: string | undefined;
  patch?: Partial<AgentContext>;
}): Promise<boolean> {
  const { runId, fixContext, findingsArtifactScope, status, expectedAttemptId, patch = {} } = opts;
  const updated = await withNativeReviewMutation(() =>
    upsertAgentContext(
      runId,
      'review-fix',
      { id: fixContext.id },
      {
        resolvePatch: (current) =>
          canSettleRecoveredFixContext(
            current,
            fixContext,
            expectedAttemptId,
            findingsArtifactScope,
          )
            ? {
                id: fixContext.id,
                status,
                completedAt: new Date().toISOString(),
                ...(expectedAttemptId ? { signalAttemptId: expectedAttemptId } : {}),
                ...patch,
              }
            : null,
      },
    ),
  );
  return updated !== null;
}

async function resolveRecoveredFixDelivery(opts: {
  vars: SlotVars;
  runId: string;
  run: Run | undefined;
  fixContext: AgentContext;
  fixSignalPath: string;
  workerRunner: string;
  model: string;
  setProgressDetail: (runId: string, detail: string) => void;
}): Promise<{ delivery: FixPromptDeliveryResult; fixSignal: WorkerSignal | undefined }> {
  const { vars, runId, run, fixContext, fixSignalPath, workerRunner, model, setProgressDetail } =
    opts;
  const expectedWorkerModel = resolveWorkerModel(run, workerRunner, model);
  const fixContextMatchesWorker =
    normalizeRunner(fixContext.runner) === normalizeRunner(workerRunner) &&
    (!fixContext.model?.trim() || fixContext.model.trim() === expectedWorkerModel);
  let delivery: FixPromptDeliveryResult = fixContextMatchesWorker
    ? await resumeReviewFixPromptDelivery(vars, runId, fixContext)
    : { status: 'relaunch-required' };
  if (!fixContextMatchesWorker) {
    debugReviewLog(
      `[review] run ${runId.slice(0, 8)} — fix context ${fixContext.runner}/${fixContext.model ?? 'default'} does not match worker ${workerRunner}/${expectedWorkerModel}; relaunching with worker model`,
    );
  }
  debugReviewLog(`[review] run ${runId.slice(0, 8)} — recovered fix prompt ${delivery.status}`);
  const acceptedFixTurn = fixContext.promptAcceptance?.turnToken ?? fixContext.nativeCommandId;
  if (
    delivery.status === 'deferred' &&
    acceptedFixTurn &&
    (await reviewFixTurnIsActive(vars, runId, workerRunner, acceptedFixTurn))
  ) {
    delivery = { status: 'delivered', turnToken: acceptedFixTurn };
  }
  let fixSignal: WorkerSignal | undefined;
  let deliveryContext = fixContext;
  // Reconcile one delivery, with at most one replacement of a missing runner.
  for (let replacement = 0; replacement < 2 && !fixSignal; replacement += 1) {
    if (delivery.status === 'deferred') {
      setProgressDetail(
        runId,
        'Recovered reviewer findings; reconciling fix prompt acknowledgement...',
      );
      const reconciled = await reconcileRecoveredFixPromptDelivery(
        vars,
        runId,
        deliveryContext,
        FIX_PROMPT_RECOVERY_DEPS,
        {
          isActive: () => reviewFixHasActivity(vars, runId, workerRunner),
          readMatchingSignal: async () => {
            fixSignal = matchingRecoveredFixSignal(
              runId,
              fixContext,
              await readOptionalReviewFixSignal(vars, fixSignalPath),
            );
            return Boolean(fixSignal);
          },
        },
      );
      if (reconciled.status === 'signal-present') break;
      delivery = reconciled;
      // The operator's Replay found no proof again: only a new send can move this round.
      if (
        delivery.status === 'blocked' &&
        delivery.reason === REVIEW_FIX_DELIVERY_UNCONFIRMED &&
        operatorReplayedSinceSend(runId, fixContext.id)
      ) {
        delivery = { status: 'relaunch-required' };
      }
    }
    if (delivery.status !== 'relaunch-required' || replacement > 0) break;
    if (!(await relaunchWorkerForFix(vars, workerRunner, model, runId))) {
      delivery = { status: 'blocked', reason: 'Review-fix worker relaunch failed' };
      break;
    }
    deliveryContext =
      getRun(runId)?.agentContexts?.find(
        (candidate) => candidate.role === 'review-fix' && candidate.taskFile,
      ) ?? fixContext;
    // The relaunch recorded what it handed over: its marker says whether a send remains.
    delivery = await resumeReviewFixPromptDelivery(vars, runId, deliveryContext);
  }
  return { delivery, fixSignal };
}

async function handleUndeliveredRecoveredFix(opts: {
  vars: SlotVars;
  taskDir: string;
  runId: string;
  fixContext: AgentContext;
  fixSignalPath: string;
  delivery: Exclude<FixPromptDeliveryResult, { status: 'delivered' }>;
  mode: ReviewMode;
  reviewedLoop: number;
  issues: ReviewIssue[];
  priorResult: ReviewAgentResult;
  validationDepth: ReviewValidationDepth;
  findingsArtifactScope: string | null | undefined;
  recoveredRetryCount: number;
  maxRetries: number;
  start: number;
  fixSendMayBeExecuting: () => boolean;
}): Promise<RecoveredFixWaitOutcome> {
  const {
    vars,
    taskDir,
    runId,
    fixContext,
    fixSignalPath,
    delivery,
    mode,
    reviewedLoop,
    issues,
    priorResult,
    validationDepth,
    findingsArtifactScope,
    recoveredRetryCount,
    maxRetries,
    start,
    fixSendMayBeExecuting,
  } = opts;
  const lateSignal = matchingRecoveredFixSignal(
    runId,
    fixContext,
    await readOptionalReviewFixSignal(vars, fixSignalPath),
  );
  if (lateSignal) return { outcome: 'signal', fixSignal: lateSignal };
  // The engine holds a step error with agents maybe running on the worker-left-running card.
  if (delivery.reason === REVIEW_FIX_DELIVERY_UNCONFIRMED && fixSendMayBeExecuting())
    throw new ReviewFixDeliveryError(delivery.reason);
  const settled = await settleRecoveredFixContext({
    runId,
    fixContext,
    findingsArtifactScope,
    status: 'blocked',
    expectedAttemptId: fixContext.signalAttemptId ?? undefined,
  });
  if (!settled) return { outcome: 'early', result: null };
  const reason = delivery.reason ?? 'Recovered review fix worker could not accept its prompt';
  return {
    outcome: 'early',
    result: await undeliveredReviewFixResult({
      result: priorResult,
      reason,
      run: getRun(runId),
      retryCount: recoveredRetryCount,
      maxRetries,
      start,
      attempts: [
        {
          mode,
          loopNumber: reviewedLoop,
          verdict: 'issues',
          unresolvedCount: issues.length,
          issues,
          validationDepth,
        },
      ],
      readSnapshot: async () =>
        (await readPersistedReviewSnapshot(vars, taskDir, reviewedLoop, findingsArtifactScope))
          ?.snapshot,
    }),
  };
}

async function awaitRecoveredFixSignalWithWatcher(opts: {
  vars: SlotVars;
  taskDir: string;
  runId: string;
  recoveryGeneration: number;
  recoveredRetryCount: number;
  fixContext: AgentContext;
  rawSignal: string | null;
  workerRunner: string;
  delivery: FixPromptDeliveryResult;
}): Promise<RecoveredFixWaitOutcome> {
  const {
    vars,
    taskDir,
    runId,
    recoveryGeneration,
    fixContext,
    rawSignal,
    workerRunner,
    delivery,
  } = opts;
  const fixActive =
    delivery.status === 'delivered' &&
    delivery.turnToken &&
    (await reviewFixTurnIsActive(vars, runId, workerRunner, delivery.turnToken));
  if (runSupersededSince(getRun(runId), recoveryGeneration)) {
    return { outcome: 'early', result: null };
  }
  updateRun(runId, { status: fixActive ? 'fixing' : 'reconciling' });
  const fixTaskPath = slotTaskRelPath(vars, taskDir, REVIEW_FIX_CHECKLIST_TARGET.checklist);
  const fixWatcher = startProgressWatcher(vars, fixTaskPath, runId, 'Fix', {
    isCurrent: captureNativeReviewOperationCheck(),
  });
  let expiredAttemptId: string | undefined;
  let waitFailure: unknown;
  let fixSignal: WorkerSignal | undefined;
  try {
    const deliveredTurnToken = delivery.status === 'delivered' ? delivery.turnToken : undefined;
    fixSignal = await awaitReviewFixSignal(
      runId,
      deliveredTurnToken,
      opts.recoveredRetryCount,
      () =>
        waitForWorkerSignal(
          vars,
          taskDir,
          FEEDBACK_TIMEOUT_MS,
          rawSignal ?? '',
          () => reviewFixHasActivity(vars, runId, workerRunner, deliveredTurnToken),
          () =>
            getRun(runId)?.agentContexts?.find((context) => context.id === fixContext.id)
              ?.signalAttemptId ?? undefined,
          (attemptId) => {
            expiredAttemptId = attemptId;
          },
          getRunnerDefinition(workerRunner, getRun(runId)?.scripted).feedbackTiming?.pollMs,
        ),
    );
  } catch (error) {
    waitFailure = error;
    throw error;
  } finally {
    await finishReviewCleanup(waitFailure, [() => fixWatcher.stop()]);
  }
  return fixSignal ? { outcome: 'signal', fixSignal } : { outcome: 'timeout', expiredAttemptId };
}

/**
 * Take over what the worker signalled before the watch was armed: a remote watch reports later
 * writes only. A running signal binds its attempt id, without which the wait refuses that
 * attempt's completion; a terminal one already ends the wait.
 */
async function reconcileRetainedFixSignal(
  vars: SlotVars,
  runId: string,
  fixContext: AgentContext,
  fixSignalPath: string,
): Promise<WorkerSignal | undefined> {
  const raw = await readOptionalReviewFixSignal(vars, fixSignalPath);
  assertNativeReviewOperationCurrent();
  const current =
    getRun(runId)?.agentContexts?.find((context) => context.id === fixContext.id) ?? fixContext;
  const finished = matchingRecoveredFixSignal(runId, current, raw);
  if (finished || !raw) return finished;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // The worker may be mid-write; the wait reads the file again.
    return undefined;
  }
  const normalized = normalizeWorkerSignal(parsed);
  if (!normalized.ok) return undefined;
  const { signal } = normalized;
  if (
    signal.status === 'running' &&
    signal.attemptId &&
    signal.attemptId !== current.signalAttemptId &&
    recoveredFixSignalMatches(signal, current)
  )
    await withNativeReviewMutation(() =>
      applyRunningWorkerSignalToContext(vars.slotId, runId, signal, 'review-fix', fixContext.id),
    );
  return undefined;
}

export async function reconcileAndAwaitRecoveredFixSignal(opts: {
  vars: SlotVars;
  taskDir: string;
  runId: string;
  run: Run | undefined;
  recoveryGeneration: number;
  fixContext: AgentContext;
  fixSignalPath: string;
  rawSignal: string | null;
  workerRunner: string;
  model: string;
  mode: ReviewMode;
  reviewedLoop: number;
  issues: ReviewIssue[];
  priorResult: ReviewAgentResult;
  validationDepth: ReviewValidationDepth;
  findingsArtifactScope: string | null | undefined;
  recoveredRetryCount: number;
  maxRetries: number;
  start: number;
  fixSendMayBeExecuting: () => boolean;
  setProgressDetail: (runId: string, detail: string) => void;
  adoptFixTurn?: AdoptedFixTurn;
}): Promise<RecoveredFixWaitOutcome> {
  // The progress watcher below only observes checkboxes. Restore the signal
  // subscription too, so recovery can bind a new worker attempt before waiting.
  if (opts.run?.transport !== 'native') {
    await watchContext(opts.vars.slotId, opts.fixContext, {
      assertCurrent: async () => assertNativeReviewOperationCurrent(),
    });
  }
  const retained = await reconcileRetainedFixSignal(
    opts.vars,
    opts.runId,
    opts.fixContext,
    opts.fixSignalPath,
  );
  if (retained) return { outcome: 'signal', fixSignal: retained };
  if (opts.adoptFixTurn) {
    // The interrupted step may have pointed the worker's mark helper back at TASK.md.
    await withNativeReviewMutation(() =>
      syncChecklistTargetForRole(opts.vars, opts.taskDir, 'review-fix', {
        ciBaseRef: opts.fixContext.deliveryBaselineRef,
      }),
    );
    const delivery = { status: 'delivered', turnToken: opts.adoptFixTurn.turnToken } as const;
    return awaitRecoveredFixSignalWithWatcher({ ...opts, delivery });
  }
  const { delivery, fixSignal } = await resolveRecoveredFixDelivery(opts);
  if (fixSignal) return { outcome: 'signal', fixSignal };

  if (delivery.status !== 'delivered' && delivery.status !== 'deferred') {
    return handleUndeliveredRecoveredFix({ ...opts, delivery });
  }
  return awaitRecoveredFixSignalWithWatcher({ ...opts, delivery });
}
