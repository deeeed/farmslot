import { randomUUID } from 'node:crypto';

import {
  allocateReviewerContext,
  DEFAULT_BRANCH,
  isTerminalRunStatus,
  type ReviewDiffSnapshot,
  type ReviewMode,
  type ReviewSessionFallback,
  type ReviewValidationDepth,
  type RunnerSessionUsage,
} from '@farmslot/protocol';
import { reviewArtifactDir } from '@farmslot/review-dispatch';
import { resolveEffectiveDomain, resolveRunnerPath } from '@farmslot/slot-config';

import { markAgentContextStatus, upsertAgentContext } from '../agents/contexts.js';
import { getProjectField, loadProjectVars, loadSlotVars } from '../core/config.js';
import { execOnSlot, isLocal } from '../core/exec.js';
import { GatewayMethodError } from '../core/method-error.js';
import { slotFileExists } from '../core/slot-io.js';
import { shellQuote } from '../core/tmux.js';
import { readEvalReviewContribution, recordEvalJudgeResult } from '../evals/judge.js';
import { readProofOutput } from '../evals/proof-output.js';
import {
  isNodeTransportUnavailableError,
  resolveAfterNodeReconnect,
  withNodeReconnectWait,
} from '../fleet/node-rpc.js';
import { hasUserSlotChanges } from '../fleet/slot-scaffolding.js';
import { writeTextFileOnSlot } from '../methods/dispatch/slot-file-write.js';
import { probeWorkerSignalForRun } from '../run-engine/run-monitor.js';
import { stackPrBase } from '../run-engine/stack-base.js';
import { copyTaskFilesToSlot } from '../run-engine/task-sync.js';
import { captureSessionAtEnd } from '../run-traces/session-capture.js';
import { assertNativeRunnerAuthReady } from '../runners/native/auth-preflight.js';
import { validateNativeRunner } from '../runners/native/manager.js';
import { nativeReviewerOwner, nativeReviewerResultSchema } from '../runners/native/review-owner.js';
import {
  clearNativeWorkerStopUnconfirmed,
  markNativeWorkerStopUnconfirmed,
} from '../runners/native/stop-unconfirmed.js';
import { cancelNativeWorkerContext, dispatchNativeWorker } from '../runners/native/worker.js';
import {
  readNativeWorkerCommandError,
  readNativeWorkerSnapshot,
} from '../runners/native/worker-control.js';
import {
  NativeReviewerEmptyThreadError,
  NativeWorkerOperationUncertainError,
} from '../runners/native/worker-error.js';
import {
  inspectNativeWorkerProfile,
  nativeWorkerProfileForRunner,
} from '../runners/native/worker-profile.js';
import { resumeNativeWorker } from '../runners/native/worker-recovery.js';
import { PromptDeliveryUncertainError, runnerDefaultSafetyTier } from '../runners/registry.js';
import {
  clearRunActiveTaskFile,
  getAllRunsWithArchived,
  getRun,
  persistRunNow,
  updateRun,
} from '../runs/store.js';
import { nativeRunUsageWindow } from '../runtime/native-session-usage.js';
import { preferSessionUsage } from '../runtime/reviewer-usage.js';
import { extractNativeAgentSessionUsage } from '../runtime/session-usage.js';
import { assertNativeRunOwner } from '../security/native-worker-owner.js';
import {
  restoreWorkerChecklistTargetFromSlot,
  syncChecklistTargetForRole,
  targetForChecklistBasename,
  taskDirRelPath,
} from '../tasks/checklist-target.js';
import { shouldApplyArtifactOnlyTaskPolicy } from '../tasks/run-contract.js';
import { unwatchContext } from '../tasks/watcher.js';

import { finishReviewCleanup } from './cleanup.js';
import { logRecommendationCorrection, readReviewFeedback } from './feedback.js';
import { interdiffFallback, interdiffReviewScope } from './interdiff.js';
import {
  continueNativeReviewCompletion,
  NativeReviewPassWithoutSignalError,
} from './native-review-completion.js';
import {
  assertNativeReviewOperationCurrent,
  captureNativeReviewOperationCheck,
  nativeReviewOperationIsCurrent,
  withNativeReviewMutation,
  withNativeReviewOperation,
} from './native-review-operation.js';
import { watchNativeReviewCompletion } from './native-review-wake.js';
import { refuseReviewerApprovals } from './native-reviewer-approvals.js';
import {
  capturePipelineVisualInput,
  collectPipelineVisualResult,
  pipelineReviewResultSchema,
  pipelineVisualReviewPrompt,
} from './pipeline-visual-review.js';
import { startProgressWatcher } from './progress.js';
import {
  applyTerminalReviewSignal,
  continuationReviewScope,
  deltaFallbackReviewScope,
  isLiveNativeReviewer,
  nativeReviewerContextPrefix,
  persistReviewOutputArtifacts,
  prependReviewerExecutionContract,
  readTerminalReviewSignal,
  refundedNativeReviewer,
  type ReReviewContinuation,
  resolveNativeReviewLaunchEffort,
  type ReviewAgentResult,
  reviewChecklistMarkPrompt,
  reviewerChecklistBasename,
  reviewerFeedbackRelPath,
  reviewerResultRelPath,
  reviewerScratchRule,
  scopeReviewFeedbackPath,
  workingTreeReviewScope,
} from './review-agent.js';
import {
  admitReviewRound,
  recordReviewRoundVerdict,
  reviewLaunchStartedAt,
  reviewPolicyRound,
  reviewRoundAdmissionId,
  settleReviewRoundNoVerdict,
} from './review-round-budget.js';
import { noteReviewInputsAtLaunch } from './reviewed-inputs.js';
import { ReviewerProgressClock } from './reviewer-progress.js';
import {
  claimWarmReviewerSession,
  invalidateWarmReviewerSessions,
  registerWarmReviewerSession,
  resolveWarmReviewerSession,
  reviewPRIdentity,
  usableRetainedReviewer,
  warmLineageScope,
  type WarmReviewerScope,
  WarmReviewRefusal,
} from './session-mode.js';
import {
  captureReviewDeltaSnapshot,
  captureReviewSnapshot,
  durationBetween,
  execReadOnlyReviewProbe,
  preferredRemoteReviewBaseRef,
  readPersistedReviewSnapshot,
  removeSlotFiles,
} from './snapshots.js';
import { expandReviewTemplate } from './templates.js';
import {
  classifyNativeReviewerProviderFailure,
  isRecoverableReviewInfrastructureError,
  isRecoverableReviewStartupError,
  isReviewerCapacityError,
  isTerminalReviewArtifactError,
  isUncertainReviewerOperation,
  nativeReviewerFailure,
  reviewerExitForNativeSnapshot,
  ReviewerStartupError,
  ReviewSnapshotUnavailableError,
  TerminalReviewArtifactError,
  terminalReviewArtifactErrorForCompletion,
} from './terminal-result.js';
import { UncommittedReviewFixError } from './uncommitted-fix-error.js';

type NativeReviewInput = {
  vars: Awaited<ReturnType<typeof loadSlotVars>>;
  runner: string;
  model: string;
  taskDir: string;
  runId: string;
  reviewTimeoutMs: number;
  loopNumber: number;
  validationDepth: ReviewValidationDepth;
  artifactScope?: string | null;
  mode: ReviewMode;
  reviewId?: string | null;
  effort?: string | null;
  /** A validated re-review: an unavailable session runs the delta-scoped COLD fallback. */
  rereview?: ReReviewContinuation | null;
};

/** The retained reviewer's resume never started; the attempt continues as the fallback. */
class NativeReviewResumeFailure extends Error {
  override name = 'NativeReviewResumeFailure';
  /**
   * Authorized only once any created native session binding is confirmed stopped
   * (or no native binding was created). Prevents starting a cold fallback while
   * an uncertain warm launch/handoff lease may still be active.
   */
  fallbackAuthorized = false;
  constructor(
    readonly refusal: WarmReviewRefusal,
    readonly roundId: string,
    readonly contextId: string,
    /** The admitted attempt's launch time: its receipt and any reattach key on it. */
    readonly startedAt: string,
    options: ErrorOptions,
  ) {
    super(refusal.message, options);
  }
}

const WARM_BUSY_POLL_MS = 250;

// The completion loop refuses every approval the reviewer asks for (refuseReviewerApprovals).
const REFUSED_APPROVALS =
  '\nRunner actions that need approval are refused, never asked: do not retry them; continue the review from the code.';

/**
 * Stop a settled reviewer's process; its saved conversation stays resumable.
 *
 * WARM does not need the live process: a re-review transfers the stopped session
 * and resumes it (dispatchNativeWorker's handoff). A live idle reviewer only held
 * its process and MCP servers until the slot changed hands (TAT-4006 run 7721a02b's
 * reviewer outlived its result by five hours). The verdict is already recorded, so
 * an unconfirmed stop is reported, not raised: its binding stays held, and the next
 * reuse of the slot stops it (retireNativeWorkersForSlot).
 */
export async function stopSettledReviewer(runId: string, contextId: string): Promise<void> {
  const context = getRun(runId)?.agentContexts?.find((candidate) => candidate.id === contextId);
  if (!context) return;
  try {
    await cancelNativeWorkerContext(runId, context);
  } catch (error) {
    console.warn(
      `[review] ${runId.slice(0, 8)}: settled reviewer ${contextId} did not confirm its stop: ${(error as Error).message}`,
    );
  }
}

export async function runNativeReviewAgent(input: NativeReviewInput): Promise<ReviewAgentResult> {
  const run = getRun(input.runId);
  if (!run) throw new Error('Native review run not found');
  return withNativeReviewOperation(run, () => runOwnedNativeReviewAgent(input));
}

async function runOwnedNativeReviewAgent(input: NativeReviewInput): Promise<ReviewAgentResult> {
  try {
    return await runNativeReviewAttempt(input);
  } catch (error) {
    if (
      !(error instanceof NativeReviewResumeFailure) ||
      !error.fallbackAuthorized ||
      getRun(input.runId)?.agentContexts?.some(
        (context) =>
          context.id === error.contextId &&
          ['launching', 'working', 'waiting'].includes(context.status),
      )
    )
      throw error;
    // The farm failed before this retained reviewer accepted its initial command.
    // Its replacement keeps this failed launch's receipt and bounded failure count.
    // Keep stopUnconfirmedAt persisted until this fallback settlement is durable.
    await settleReviewRoundNoVerdict(
      input.runId,
      error.roundId,
      error.refusal.message,
      'infrastructure-fallback',
    );
    const fallbackCtx = getRun(input.runId)?.agentContexts?.find((c) => c.id === error.contextId);
    if (fallbackCtx?.nativeSession?.stopUnconfirmedAt) {
      await clearNativeWorkerStopUnconfirmed(input.runId, fallbackCtx);
    }
    return runNativeReviewAttempt(input, error);
  }
}

async function runNativeReviewAttempt(
  input: NativeReviewInput,
  resumeFailure?: Pick<NativeReviewResumeFailure, 'refusal' | 'roundId' | 'startedAt'>,
): Promise<ReviewAgentResult> {
  const { vars, runId, runner, model, taskDir, loopNumber, artifactScope, validationDepth } = input;
  const original = getRun(runId);
  if (!original) throw new Error('Native review run not found');
  assertNativeRunOwner(original);
  validateNativeRunner(runner, model);
  const generation = original.engineState?.generation ?? 0;
  const admit = () => {
    assertNativeReviewOperationCurrent();
    const run = getRun(runId);
    if (
      !run ||
      isTerminalRunStatus(run.status) ||
      run.slotId !== vars.slotId ||
      (run.engineState?.generation ?? 0) !== generation
    )
      throw new Error('Native review was superseded by another run action');
    assertNativeRunOwner(run);
    return run;
  };
  // A reload re-enters REVIEW before the review node reconnects; wait for it, not fail the run.
  const ownerPrincipalId = await withNodeReconnectWait(
    async () => resolveAfterNodeReconnect(vars.machine, () => nativeReviewerOwner(original, vars)),
    admit,
    // An absent node cannot prove that its retained reviewer stopped. Keep the
    // same reviewer until reconnect or an operator action supersedes this run.
    Number.POSITIVE_INFINITY,
  );
  admit();
  const allocated = allocateReviewerContext({ runId, runner, model });
  const contextPrefix = nativeReviewerContextPrefix({
    runId,
    runner,
    model,
    generation,
    taskDir,
    artifactScope,
    loopNumber,
  });
  const retryContextId =
    !resumeFailure && input.mode === 'warm' ? input.rereview?.retryContextId : undefined;
  const retry = retryContextId
    ? refundedNativeReviewer(original, {
        runner,
        model,
        taskDir,
        artifactScope,
        reviewId: input.reviewId,
        effort: input.effort,
      })
    : undefined;
  if (retryContextId && retry?.id !== retryContextId)
    throw new Error('The refunded reviewer attempt changed before its continuation');
  let context =
    [...(original.agentContexts ?? [])]
      .reverse()
      .find((candidate) => isLiveNativeReviewer(candidate, contextPrefix)) ?? retry;
  const contextId = context?.id ?? `${contextPrefix}-${randomUUID().slice(0, 8)}`;
  const recovering = Boolean(context?.nativeSession);
  const identity = reviewPRIdentity(original);
  const lineage =
    input.reviewId?.trim() || (input.mode === 'cold' ? artifactScope?.trim() || contextId : null);
  if (!lineage)
    throw new WarmReviewRefusal(
      'missing-session',
      'WARM requires the reviewId of the lineage being continued',
    );
  const scope: WarmReviewerScope = {
    reviewId: lineage,
    project: original.project,
    ownerPrincipalId,
    transport: 'native',
    runId,
    taskDir,
    artifactScope: artifactScope ?? null,
    runner,
    model,
    effort: input.effort?.trim() || null,
    familyId: warmLineageScope(original),
    ...identity,
  };
  let retained = null as ReturnType<typeof claimWarmReviewerSession>;
  let claimedRetained = false;
  let warmRunId: string | undefined;
  let warm: NonNullable<typeof original.agentContexts>[number] | undefined;
  let fallback = resumeFailure?.refusal;
  // Every validated re-review keeps its delta when the retained session is unavailable.
  const fallBack = (refusal: WarmReviewRefusal) => {
    if (!input.rereview) throw refusal;
    fallback = refusal;
    retained = null;
    warm = undefined;
    warmRunId = undefined;
  };
  const resolveRetained = async () => {
    const runs = await getAllRunsWithArchived();
    const session = resolveWarmReviewerSession(scope, runs);
    if (!session)
      throw new WarmReviewRefusal(
        'missing-session',
        'no verified previous reviewer of this lineage is retained',
      );
    const context = usableRetainedReviewer(
      session,
      { ownerPrincipalId, slotId: vars.slotId },
      runs,
    );
    return { session, context };
  };
  if (input.mode === 'warm' && !recovering && !fallback) {
    const deadline = Date.now() + input.reviewTimeoutMs;
    for (;;) {
      try {
        const found = await resolveRetained();
        retained = found.session;
        warm = found.context;
        warmRunId = found.session.runId;
        break;
      } catch (error) {
        if (!(error instanceof WarmReviewRefusal)) throw error;
        // A busy session is not unavailable: the re-review waits for its current turn.
        if (error.reason !== 'session-busy' || Date.now() >= deadline) {
          fallBack(error);
          break;
        }
        admit();
        await new Promise((resolve) => setTimeout(resolve, WARM_BUSY_POLL_MS));
      }
    }
  }
  if (warm?.reviewValidationDepth && warm.reviewValidationDepth !== validationDepth)
    fallBack(
      new WarmReviewRefusal(
        'session-unavailable',
        'the requested validation depth differs from the retained reviewer',
      ),
    );
  const lastReviewedHeadSha = input.rereview?.lastReviewedHeadSha ?? retained?.lastReviewedHeadSha;
  // A comparison replay's output is its uncommitted working tree (its task says not to commit),
  // so its re-review reads that tree instead of waiting for a commit that never comes. Other
  // artifact-only runs commit their work locally and keep this gate.
  const uncommittedWork = shouldApplyArtifactOnlyTaskPolicy(original);
  if (!recovering && lastReviewedHeadSha && !uncommittedWork) {
    const tree = await execReadOnlyReviewProbe(
      vars,
      'git rev-parse HEAD && git status --porcelain=v1 -z --untracked-files=all',
      { timeout: 10_000 },
      execOnSlot,
    );
    if (tree.exitCode !== 0)
      throw new Error('Re-review preflight failed: could not read HEAD and worktree status.');
    const separator = tree.stdout.indexOf('\n');
    if (tree.stdout.slice(0, separator).trim() === lastReviewedHeadSha) {
      const { projectJson } = await loadProjectVars(original.project);
      const dirtyPaths = tree.stdout
        .slice(separator + 1)
        .split('\0')
        .filter((entry) => entry && hasUserSlotChanges(entry, projectJson));
      if (dirtyPaths.length > 0)
        throw new UncommittedReviewFixError(lastReviewedHeadSha, dirtyPaths);
    }
  }
  const target = targetForChecklistBasename(reviewerChecklistBasename(contextId));
  const feedbackRelPath = reviewerFeedbackRelPath(contextId);
  const resultRelPath = reviewerResultRelPath(contextId);
  const taskMdPath = taskDirRelPath(taskDir, target.checklist);
  const artifactDir = reviewArtifactDir(loopNumber, artifactScope);
  // A fallback keeps the failed resume's launch time, so a reattach names the admitted receipt.
  const startedAt = reviewLaunchStartedAt(context, resumeFailure?.startedAt);
  const roundId = resumeFailure?.roundId ?? reviewRoundAdmissionId(lineage, loopNumber, startedAt);
  let resultSchema = context?.nativeSession?.resultSchema;
  let progress: { stop(): void | Promise<void> } | undefined;
  let completionWake: ReturnType<typeof watchNativeReviewCompletion> | undefined;
  let activeTaskSet = false;
  let primaryFailure: unknown;
  let measuredUsage: RunnerSessionUsage | undefined;
  let fallbackRecord: ReviewSessionFallback | undefined;
  let launchEffort: string | null = null;
  try {
    const reviewSnapshot = await withNativeReviewMutation(async () => {
      admit();
      if (!recovering) {
        const markerExists = await slotFileExists(vars, `${vars.remoteRepo}/${taskDir}/mark`);
        // A present marker does not prove the released task's worker artifacts survived.
        if (!markerExists || original.artifactBundle || original.output?.artifactBundle) {
          await copyTaskFilesToSlot(runId, { artifactsOnly: markerExists });
          admit();
          if (!(await slotFileExists(vars, `${vars.remoteRepo}/${taskDir}/mark`)))
            throw new Error(`Native review prepared task marker is missing: ${taskDir}/mark`);
        }
      }
      const baseRef = (await stackPrBase(original)) ?? original.repeatReviewContext?.baseRef;
      const deltaHead = retained?.lastReviewedHeadSha ?? input.rereview?.lastReviewedHeadSha;
      const priorBaseSha =
        input.rereview?.lastReviewedHeadSha === deltaHead
          ? input.rereview?.priorBaseSha
          : original.repeatReviewContext?.priorReviewedHeadSha === deltaHead
            ? original.repeatReviewContext?.priorContributionBaseSha
            : undefined;
      const delta =
        deltaHead && !recovering
          ? await captureReviewDeltaSnapshot(vars, taskDir, loopNumber, artifactScope, {
              lastReviewedHeadSha: deltaHead,
              priorBaseSha,
              baseRef,
            })
          : undefined;
      const qualifiedFallback =
        delta?.snapshot.interdiff && interdiffFallback(delta.snapshot.interdiff);
      if (retained && qualifiedFallback)
        fallBack(new WarmReviewRefusal(qualifiedFallback.reason, qualifiedFallback.detail));
      let comparedRanges = delta?.comparedRanges;
      const snapshot = recovering
        ? await readPersistedReviewSnapshot(vars, taskDir, loopNumber, artifactScope)
        : (delta ??
          (await captureReviewSnapshot(vars, taskDir, loopNumber, artifactScope, {
            mode: input.mode,
            baseRef,
            lastReviewedHeadSha: retained?.lastReviewedHeadSha,
            ...(original.engineState?.evalExperiment?.blind?.firstOutput
              ? {
                  frozenContribution: await readEvalReviewContribution(original),
                }
              : {}),
          })));
      if (
        !snapshot?.snapshot.baseSha ||
        !snapshot.snapshot.headSha ||
        snapshot.snapshot.source === 'unavailable'
      )
        throw new ReviewSnapshotUnavailableError(
          snapshot?.snapshot.missingReason,
          snapshot?.snapshot.error,
          snapshot && 'errorCause' in snapshot ? snapshot.errorCause : undefined,
        );
      const range = { baseSha: snapshot.snapshot.baseSha, headSha: snapshot.snapshot.headSha };
      let visualInput = recovering
        ? context?.pipelineVisualReviewInput
        : nativeReviewerResultSchema(vars, runner)
          ? await capturePipelineVisualInput(
              runId,
              range,
              async (ancestor, head) =>
                (
                  await execOnSlot(
                    vars,
                    `git merge-base --is-ancestor ${shellQuote(ancestor)} ${shellQuote(head)}`,
                    { timeout: 10_000 },
                  )
                ).exitCode === 0,
            )
          : undefined;
      if (!recovering) {
        // A repair review needs its own result contract; without it there is no visual authority.
        resultSchema = visualInput
          ? nativeReviewerResultSchema(vars, runner, pipelineReviewResultSchema(visualInput))
          : undefined;
        if (!resultSchema) visualInput = undefined;
      }
      if (retained && warm?.nativeSession?.resultSchema !== resultSchema) {
        fallBack(
          new WarmReviewRefusal(
            'session-unavailable',
            'the retained reviewer uses another result contract; choose cold',
          ),
        );
        // The WARM range already captured is this lineage's delta.
        comparedRanges = [`${range.baseSha}..${range.headSha}`];
      }
      fallbackRecord = fallback
        ? { reason: fallback.reason, detail: fallback.detail, comparedRanges: comparedRanges ?? [] }
        : undefined;
      if (!recovering && !retained) {
        const selectedProfile = nativeWorkerProfileForRunner(original, runner);
        if (selectedProfile) {
          await inspectNativeWorkerProfile(ownerPrincipalId, selectedProfile);
        } else if (runner !== 'codex') {
          await assertNativeRunnerAuthReady({
            runner,
            executionNodeId: isLocal(vars.host, vars.machine) ? 'local' : vars.machine,
            executable: resolveRunnerPath(vars, runner).trim() || undefined,
            env: vars.machineEnv,
          });
        }
        admit();
      }
      await admitReviewRound(runId, roundId);
      if (retained) {
        retained = claimWarmReviewerSession(scope, { consume: true });
        claimedRetained = Boolean(retained);
      }
      launchEffort = resolveNativeReviewLaunchEffort({
        requestedEffort: input.effort?.trim() || null,
        runner,
        model,
        retained: retained ? { effort: retained.effort ?? null } : null,
        recovering,
        contextEffort: context?.effort ?? null,
      });
      if (!recovering) {
        admit();
        context = (await upsertAgentContext(runId, 'review', {
          id: contextId,
          reviewId: lineage,
          label: allocated.label,
          status: 'launching',
          startedAt,
          attemptStartedAt: startedAt,
          taskFile: taskMdPath,
          signalFile: taskDirRelPath(taskDir, target.signal),
          reviewResultFile: resultRelPath,
          artifactScope: artifactScope ?? null,
          reviewLoopNumber: loopNumber,
          // Legacy sessions keep their original environment policy until a fresh launch.
          reviewValidationDepth: retained ? warm?.reviewValidationDepth : validationDepth,
          ...(fallbackRecord ? { reviewFallback: fallbackRecord } : {}),
          runner,
          model,
          ...(visualInput ? { pipelineVisualReviewInput: visualInput } : {}),
          ...(launchEffort ? { effort: launchEffort } : {}),
          target: null,
        }))!;
        await removeSlotFiles(
          vars,
          [feedbackRelPath, resultRelPath, target.signal].map(
            (file) => `${vars.remoteRepo}/${taskDir}/${file}`,
          ),
        );
        admit();
        const mark = reviewChecklistMarkPrompt(
          taskDir,
          taskMdPath,
          target,
          feedbackRelPath,
          resultRelPath,
        );
        // Reuse a full comparison; a warm/delta review needs only its full merge-base identity.
        let publicationComparison: ReviewDiffSnapshot =
          input.mode === 'warm' || delta
            ? { source: 'unavailable', capturedAt: snapshot.snapshot.capturedAt }
            : snapshot.snapshot;
        if ((input.mode === 'warm' || delta) && snapshot.snapshot.headSha) {
          const configuredBase =
            baseRef ??
            (getProjectField(
              (await loadProjectVars(original.project)).projectJson,
              'default_branch',
            ) ||
              DEFAULT_BRANCH);
          const publicationBaseRef = preferredRemoteReviewBaseRef(configuredBase) ?? configuredBase;
          const base = await execOnSlot(
            vars,
            `git merge-base ${shellQuote(publicationBaseRef)} ${shellQuote(snapshot.snapshot.headSha)}`,
            { timeout: 10_000 },
          );
          publicationComparison =
            base.exitCode === 0 && /^[a-f0-9]{40}$/iu.test(base.stdout.trim())
              ? {
                  source: 'local-git',
                  baseRef: publicationBaseRef,
                  baseSha: base.stdout.trim(),
                  headSha: snapshot.snapshot.headSha,
                  capturedAt: publicationComparison.capturedAt,
                }
              : { source: 'unavailable', capturedAt: publicationComparison.capturedAt };
        }
        let template = scopeReviewFeedbackPath(
          await expandReviewTemplate(
            vars,
            taskDir,
            runId,
            validationDepth,
            {
              ...target,
              feedback: feedbackRelPath,
            },
            publicationComparison,
          ),
          feedbackRelPath,
          resultRelPath,
        );
        // What this document gives the reviewer; a pass records it (F42).
        await noteReviewInputsAtLaunch(runId);
        // The re-review scopes name commit ranges; a comparison replay's work is not in commits.
        const workingTreeNote = uncommittedWork
          ? workingTreeReviewScope(snapshot.snapshot.headSha ?? null)
          : '';
        template = retained
          ? (snapshot.snapshot.interdiff
              ? interdiffReviewScope(
                  snapshot.snapshot.interdiff,
                  `${taskDir}/${delta?.rangeDiffPath}`,
                  input.rereview?.priorIssues ??
                    original.repeatReviewContext?.unresolvedFindings ??
                    [],
                )
              : continuationReviewScope({
                  priorHeadSha: retained.lastReviewedHeadSha,
                  currentHeadSha: snapshot.snapshot.headSha,
                  priorArtifactDir: `${retained.taskDir}/${reviewArtifactDir(retained.lastLoopNumber, retained.artifactScope)}`,
                })) +
            workingTreeNote +
            template
          : fallback
            ? (snapshot.snapshot.interdiff
                ? interdiffReviewScope(
                    snapshot.snapshot.interdiff,
                    `${taskDir}/${delta?.rangeDiffPath ?? snapshot.snapshot.diffPath}`,
                    input.rereview?.priorIssues ??
                      original.repeatReviewContext?.unresolvedFindings ??
                      [],
                    'cold',
                  )
                : deltaFallbackReviewScope({
                    reason: fallback.detail,
                    comparedRanges: comparedRanges!,
                    rangeDiffPath: delta?.rangeDiffPath && `${taskDir}/${delta.rangeDiffPath}`,
                    deltaUnavailable: delta?.deltaUnavailable,
                    priorIssues: input.rereview!.priorIssues,
                  })) +
              workingTreeNote +
              template
            : (original.engineState?.evalExperiment?.blind?.proof
                ? `Judge the frozen proof output below against every ordered AC. The implementation is supplied input, not the worker's contribution. Read its exact QA base..head context and the recorded evidence files under ${taskDir}. Judge recipe quality, evidence fit, failures, missing coverage and each AC. Read recorded CI/receipts only. Never run tests, builds, recipes, installs or probes, and never request a product fix or worker retry.\n\nFrozen proof package:\n${await readProofOutput(original)}\n\n`
                : original.engineState?.evalExperiment
                  ? `Review the frozen first-output patch in ${taskDir}/${snapshot.snapshot.diffPath}, including its uncommitted and untracked source.\n\n`
                  : `## COLD review range\n\nReview the complete PR diff ${snapshot.snapshot.baseSha}..${snapshot.snapshot.headSha} in ${taskDir}/${snapshot.snapshot.diffPath}.\n\n`) +
              template;
        admit();
        await writeTextFileOnSlot(
          vars,
          taskMdPath,
          prependReviewerExecutionContract(
            template,
            `${mark}\n\n${reviewerScratchRule(contextId, validationDepth)}`,
          ) + (visualInput ? pipelineVisualReviewPrompt(visualInput, taskDir) : ''),
        );
      }
      admit();
      updateRun(runId, { activeTaskFile: taskMdPath });
      activeTaskSet = true;
      return snapshot;
    });
    const run = admit();
    const projectVars = await loadProjectVars(run.project);
    const configuredInactivityMinutes =
      projectVars.projectJson.review?.review_inactivity_timeout_min;
    const inactivityTimeoutMs = (configuredInactivityMinutes ?? 10) * 60_000;
    const existingTerminal = recovering
      ? await probeWorkerSignalForRun(runId, vars.slotId, context!)
      : null;
    if (existingTerminal && !existingTerminal.ok && existingTerminal.code === 'artifact_contract')
      throw new TerminalReviewArtifactError(existingTerminal.message);
    if (!existingTerminal?.ok) {
      let attachedToLiveCommand = false;
      await withNativeReviewMutation(() =>
        syncChecklistTargetForRole(vars, taskDir, 'review', {
          reportPath: feedbackRelPath,
          additionalArtifactPaths: [resultRelPath],
          target,
          // A recovery does not rewrite the template, and the reviewer has been
          // editing this checklist, so its optional declarations stay as the
          // first sync froze them.
          templateJustWritten: !recovering,
        }),
      );
      if (recovering && context?.nativeSession?.generation) {
        const pendingRecovery = context.nativeSession.recovery;
        const snapshot = pendingRecovery
          ? null
          : await readNativeWorkerSnapshot(runId, 'review', contextId);
        // The accepted process retains its original launch settings across updates.
        // Reading this snapshot already fenced its owner, profile, lease and generation.
        attachedToLiveCommand = Boolean(
          context.nativeSession.acceptedAt &&
          snapshot?.session.processStopped === false &&
          ['running', 'waiting', 'idle'].includes(snapshot.session.state) &&
          snapshot.commands.some(
            (command) =>
              command.commandId === context!.nativeSession!.commandId &&
              command.generation === context!.nativeSession!.generation &&
              command.accepted,
          ),
        );
        if (pendingRecovery || snapshot?.session.processStopped) {
          admit();
          const completing = context.nativeCommandId && context.nativeCommandText;
          const continued =
            !completing &&
            snapshot &&
            existingTerminal &&
            (await continueNativeReviewCompletion({
              runId,
              context,
              vars,
              snapshot,
              probe: existingTerminal,
              assertCurrent: admit,
            }));
          if (!continued) {
            try {
              await resumeNativeWorker(runId, {
                purpose: 'review',
                contextId,
                assertCurrent: admit,
                ...(completing ? { commandId: context.nativeCommandId } : {}),
                text: completing
                  ? context.nativeCommandText!
                  : reviewChecklistMarkPrompt(
                      taskDir,
                      taskMdPath,
                      target,
                      feedbackRelPath,
                      resultRelPath,
                    ) +
                    `\n${reviewerScratchRule(contextId, validationDepth)}\nContinue this reviewer attempt and preserve completed work. Read its reviewer-specific execution contract. Do NOT run /review.` +
                    REFUSED_APPROVALS,
              });
            } catch (error) {
              if (!(error instanceof NativeReviewerEmptyThreadError)) throw error;
              throw new NativeReviewResumeFailure(
                new WarmReviewRefusal('session-unavailable', error.message),
                roundId,
                contextId,
                startedAt,
                { cause: error },
              );
            }
          }
        }
      }
      const source =
        context?.nativeSession?.handoffFrom ??
        (warm ? { runId: warmRunId!, contextId: warm.id } : undefined);
      const dispatch = () =>
        dispatchNativeWorker({
          runId,
          vars,
          role: 'review',
          contextId,
          allowOperatorWait: true,
          assertCurrent: admit,
          retainedFrom: source,
          taskFile: taskMdPath,
          signalFile: taskDirRelPath(taskDir, target.signal),
          taskId: run.ticketOrPr,
          runner,
          model,
          resultSchema,
          effort: launchEffort || undefined,
          safetyTier: run.safetyTier ?? runnerDefaultSafetyTier(runner),
          project: projectVars.projectJson,
          projectVars,
          domain: resolveEffectiveDomain(run.domain, vars.domain),
          initialPrompt:
            reviewChecklistMarkPrompt(taskDir, taskMdPath, target, feedbackRelPath, resultRelPath) +
            `\n${reviewerScratchRule(contextId, validationDepth)}\nRead the reviewer-specific execution contract. Do NOT run /review.` +
            REFUSED_APPROVALS,
          beforeInput: async () => {
            const current = admit();
            const { enforceDispatchPressureGate } = await import('../methods/dispatch/execute.js');
            await enforceDispatchPressureGate({
              machine: vars.machine,
              runId,
              run: current,
              attemptKey: `native-review:${runId}:${contextId}`,
              deps: {
                persistRun: async (id, patch) => {
                  await persistRunNow(updateRun(id, patch), 'native reviewer pressure admission');
                },
              },
            });
          },
          emit: () => {},
        });
      const dispatched =
        attachedToLiveCommand ||
        (recovering &&
          getRun(runId)?.agentContexts?.find((entry) => entry.id === contextId)?.nativeCommandId)
          ? Promise.resolve()
          : (async () => {
              try {
                await dispatch();
              } catch (error) {
                const pending = getRun(runId)?.agentContexts?.find(
                  (entry) => entry.id === contextId,
                )?.nativeSession;
                if (
                  !warm ||
                  !input.rereview ||
                  !pending?.handoffFrom ||
                  pending.acceptedAt ||
                  !nativeReviewOperationIsCurrent() ||
                  !(error instanceof NativeWorkerOperationUncertainError) ||
                  !['launch', 'handoff'].includes(error.operation)
                )
                  throw error;
                // A lost transfer/resume reply retains this exact lease, command and
                // recovery intent. Reconcile once before declaring the session unavailable.
                await dispatch();
              }
            })();
      try {
        await dispatched;
      } catch (error) {
        const current = getRun(runId);
        const accepted = current?.agentContexts?.find((candidate) => candidate.id === contextId)
          ?.nativeSession?.acceptedAt;
        // Only a resume that never started falls back: not a superseded attempt, and not a
        // delivery whose reviewer may still be running the prompt.
        if (
          !warm ||
          !input.rereview ||
          accepted ||
          !nativeReviewOperationIsCurrent() ||
          !current ||
          isTerminalRunStatus(current.status) ||
          (current.engineState?.generation ?? 0) !== generation ||
          error instanceof PromptDeliveryUncertainError ||
          (error instanceof NativeWorkerOperationUncertainError && error.operation === 'delivery')
        )
          throw error;
        const { message, cause } = error as Error;
        throw new NativeReviewResumeFailure(
          new WarmReviewRefusal(
            'session-unavailable',
            `the retained reviewer could not resume: ${message}${cause instanceof Error ? ` (${cause.message})` : ''}`,
          ),
          roundId,
          contextId,
          startedAt,
          { cause: error },
        );
      }
    }
    context = getRun(runId)!.agentContexts!.find((candidate) => candidate.id === contextId)!;
    let reviewBinding = context.nativeSession!;
    completionWake = watchNativeReviewCompletion({
      runId,
      slotId: vars.slotId,
      contextId,
      binding: reviewBinding,
    });
    progress = startProgressWatcher(vars, `${vars.remoteRepo}/${taskMdPath}`, runId, 'Review', {
      contextId,
      role: 'review',
      isCurrent: captureNativeReviewOperationCheck(),
    });
    const acceptedAt = Date.parse(reviewBinding.acceptedAt ?? startedAt);
    let monitoringStartedAt = Math.min(Date.now(), acceptedAt);
    let deadline = monitoringStartedAt + input.reviewTimeoutMs;
    const progressClock = new ReviewerProgressClock(monitoringStartedAt, inactivityTimeoutMs);
    const pollMs = 500;
    let turnStarted = false;
    let resultWithoutSignal = false;
    let eventCursor: number | undefined;
    // A slow or briefly unreachable node is not a reviewer failure: the reviewer runs on and its
    // progress waits on the node. Only a node silent for a whole inactivity window fails it.
    let answeredAt = Date.now();
    let deferredSince: number | undefined;
    const deferRead = async (error: unknown) => {
      if (!isNodeTransportUnavailableError(error) || Date.now() - answeredAt >= inactivityTimeoutMs)
        throw error;
      if (deferredSince === undefined) {
        deferredSince = Date.now();
        console.warn(`[review] ${runId.slice(0, 8)}: reviewer reads deferred: ${error.message}`);
      }
      await completionWake!.wait(500);
    };
    while (true) {
      completionWake.beforeRead();
      const latest = admit().agentContexts?.find((candidate) => candidate.id === contextId);
      if (
        !latest ||
        latest.nativeSession?.releasedAt ||
        latest.nativeSession?.sessionId !== reviewBinding.sessionId ||
        latest.nativeSession.leaseId !== reviewBinding.leaseId ||
        latest.nativeSession.generation !== reviewBinding.generation ||
        latest.taskFile !== taskMdPath
      )
        throw new Error('Native reviewer context changed during completion monitoring');
      // A resumed process can bootstrap a fresh signal attempt. Read the watcher's
      // current binding so its valid terminal signal is not compared with the old one.
      context = latest;
      const readAt = Date.now();
      let snapshot: Awaited<ReturnType<typeof readNativeWorkerSnapshot>>;
      try {
        snapshot = await readNativeWorkerSnapshot(runId, 'review', contextId, {
          after: eventCursor,
          limit: 500,
        });
      } catch (error) {
        await deferRead(error);
        continue;
      }
      answeredAt = readAt;
      if (deferredSince !== undefined) {
        console.warn(
          `[review] ${runId.slice(0, 8)}: reviewer reads answered again after ${Date.now() - deferredSince}ms`,
        );
        deferredSince = undefined;
      }
      eventCursor = snapshot.cursor;
      for (const event of snapshot.events) {
        if (
          event.sessionId !== reviewBinding.sessionId ||
          event.generation !== reviewBinding.generation ||
          event.commandId !== context.nativeSession!.commandId
        )
          continue;
        if (['turn.started', 'text.delta', 'tool.started', 'tool.completed'].includes(event.type))
          turnStarted = true;
        if (event.type === 'command.accepted') {
          // Recovery preserves the admitted attempt and can accept a new command
          // long after its first process. Use that command's real startup clock.
          const commandAcceptedAt = Math.min(Date.now(), Date.parse(event.at));
          if (commandAcceptedAt > monitoringStartedAt) {
            monitoringStartedAt = commandAcceptedAt;
            deadline = commandAcceptedAt + input.reviewTimeoutMs;
            progressClock.restart(commandAcceptedAt);
          }
        } else progressClock.observe(event);
      }
      let refused: number;
      try {
        refused = await refuseReviewerApprovals(context.nativeSession!, snapshot);
      } catch (error) {
        // A lost refusal reply leaves the request pending or answered; the next read shows which.
        await deferRead(error);
        continue;
      }
      if (refused)
        console.warn(`[review] ${runId.slice(0, 8)}: refused ${refused} runner approval(s)`);
      const command = snapshot.commands.find(
        (command) => command.commandId === context!.nativeSession!.commandId,
      );
      const probe = await probeWorkerSignalForRun(runId, vars.slotId, context);
      if (probe.ok || probe.code === 'non_terminal') {
        for (const event of probe.signal?.checklistTiming?.events ?? [])
          progressClock.record(event.checkedAt);
      }
      if (!probe.ok && probe.code === 'artifact_contract')
        throw new TerminalReviewArtifactError(probe.message);
      const completion = await continueNativeReviewCompletion({
        runId,
        context,
        vars,
        snapshot,
        probe,
        assertCurrent: admit,
      });
      if (completion === 'result') {
        resultWithoutSignal = true;
        break;
      }
      if (completion === 'continued') {
        context = admit().agentContexts!.find((candidate) => candidate.id === contextId)!;
        reviewBinding = context.nativeSession!;
        turnStarted = false;
        eventCursor = undefined;
        continue;
      }
      if (
        completion !== 'deferred' &&
        probe.ok &&
        command?.state === 'completed' &&
        command.outcome === 'completed'
      )
        break;
      if (
        completion !== 'deferred' &&
        (['closed', 'failed'].includes(snapshot.session.state) || command?.outcome === 'failed')
      ) {
        // Drain remaining event pages before concluding `!turnStarted` so a warm
        // session whose `turn.started` sits on a later page is not misclassified as
        // a startup exit.
        if (!turnStarted && snapshot.hasMore) {
          let drainCursor = snapshot.cursor;
          let page = snapshot;
          while (!turnStarted && page.hasMore) {
            const next = await readNativeWorkerSnapshot(runId, 'review', contextId, {
              after: drainCursor,
              limit: 500,
            });
            for (const event of next.events) {
              if (
                event.sessionId === reviewBinding.sessionId &&
                event.generation === reviewBinding.generation &&
                event.commandId === context.nativeSession!.commandId &&
                ['turn.started', 'text.delta', 'tool.started', 'tool.completed'].includes(
                  event.type,
                )
              ) {
                turnStarted = true;
                break;
              }
            }
            page = next;
            if (next.cursor <= drainCursor) break;
            drainCursor = next.cursor;
          }
        }
        const failure =
          command?.outcome === 'failed'
            ? await readNativeWorkerCommandError(runId, 'review', contextId)
            : undefined;
        const reason =
          snapshot.session.error ?? 'Native reviewer stopped without a valid terminal signal';
        const authOrExitError = reviewerExitForNativeSnapshot(snapshot, failure, {
          startup: !turnStarted,
        });
        if (authOrExitError instanceof GatewayMethodError) throw authOrExitError;
        if (authOrExitError instanceof ReviewerStartupError) throw authOrExitError;
        const providerError = classifyNativeReviewerProviderFailure(failure, snapshot);
        if (providerError) throw providerError;
        if (authOrExitError) throw authOrExitError;
        if (!turnStarted) {
          throw new ReviewerStartupError(failure?.message ?? reason, { cause: failure });
        }
        throw failure ?? new Error(reason);
      }
      // Drain this lease's history before judging silence; later pages can hold
      // activity that happened while the gateway was offline.
      if (snapshot.hasMore) continue;
      const now = Date.now();
      if (progressClock.expired(now) || (now >= deadline && !progressClock.observedProgress)) {
        if (!turnStarted && (!command || !['completed', 'failed'].includes(command.state)))
          throw new Error(
            `Native reviewer never started a turn within ${now - monitoringStartedAt}ms ` +
              `(session ${reviewBinding.sessionId}; command ${context.nativeSession!.commandId}; ` +
              `receipt ${command?.state ?? 'missing'})`,
          );
        if (
          command?.state === 'completed' &&
          command.outcome === 'completed' &&
          !probe.ok &&
          probe.code === 'missing'
        )
          throw new Error(
            `Native reviewer completed its turn but its terminal signal remains unavailable: ${probe.message}`,
          );
        if (
          command?.state === 'completed' &&
          !probe.ok &&
          probe.code === 'terminal_contract_infrastructure'
        )
          throw new Error(
            `Native reviewer completed its turn but its terminal signal could not be checked: ${probe.message}`,
          );
        throw new Error(progressClock.failureMessage(now, input.reviewTimeoutMs));
      }
      await completionWake.wait(pollMs);
    }
    admit();
    // A valid ISSUES result accepted without its terminal mark has no signal to apply.
    const terminal = resultWithoutSignal
      ? undefined
      : await readTerminalReviewSignal(vars, taskDir, target.signal);
    const feedback = applyTerminalReviewSignal(
      await readReviewFeedback(
        vars,
        taskDir,
        feedbackRelPath,
        resultRelPath,
        reviewPolicyRound(getRun(runId), roundId),
      ),
      terminal,
    );
    // The completion check accepted ISSUES only; a re-read that no longer says so is refused.
    if (resultWithoutSignal && feedback.verdict !== 'issues')
      throw new NativeReviewPassWithoutSignalError(
        'Native reviewer result changed after it was accepted without a terminal signal; only an ISSUES result is taken without one',
      );
    logRecommendationCorrection(contextId, feedback);
    const error = terminalReviewArtifactErrorForCompletion(
      contextId,
      feedback.terminalInvalidReason,
    );
    if (error) throw error;
    const visualResult = !feedback.incomplete
      ? collectPipelineVisualResult(
          admit(),
          context,
          await readNativeWorkerSnapshot(runId, 'review', contextId),
        )
      : undefined;
    const persisted = await withNativeReviewMutation(() =>
      persistReviewOutputArtifacts({
        vars,
        taskDir,
        taskMdPath,
        signalBasename: target.signal,
        feedbackRelPath,
        resultRelPath,
        artifactDir,
        feedbackIncomplete: feedback.incomplete ?? false,
      }),
    );
    const usage = preferSessionUsage(
      context.usage,
      await extractNativeAgentSessionUsage({
        vars,
        runner,
        runnerSessionId: context.runnerSessionId ?? null,
        runnerSessionPath:
          context.runnerSessionPath ??
          (retained?.runnerSessionId === context.runnerSessionId
            ? retained?.runnerSessionPath
            : null),
        nativeSession: context.nativeSession,
        usageWindow: nativeRunUsageWindow(admit(), {
          runner,
          runnerSessionId: context.runnerSessionId,
          startedAt: context.nativeSession?.launchRequestedAt ?? context.startedAt ?? startedAt,
        }),
      }),
    );
    measuredUsage = usage;
    const completedAt = new Date().toISOString();
    admit();
    if (original.engineState?.evalExperiment && !feedback.incomplete) {
      const artifactPaths = [...reviewSnapshot.artifactPaths, ...persisted.artifactPaths];
      const reviewerSessionId = context.runnerSessionId;
      await withNativeReviewMutation(() =>
        recordEvalJudgeResult(
          original,
          {
            ...feedback,
            reviewId: lineage,
            reviewerSessionId,
            runner,
            model,
            effort: launchEffort,
            mode: 'cold',
            validationDepth,
            retryCount: 0,
            maxRetries: 0,
            reviewSnapshot: reviewSnapshot.snapshot,
            usage,
            attempts: [
              {
                mode: 'cold',
                loopNumber: 1,
                verdict: feedback.verdict,
                issues: feedback.issues,
                unresolvedCount: feedback.issues.length,
                validationDepth,
                usage,
                reviewSnapshot: reviewSnapshot.snapshot,
                artifactPaths,
                startedAt,
                completedAt,
              },
            ],
          },
          contextId,
        ),
      );
    }
    await withNativeReviewMutation(() =>
      upsertAgentContext(
        runId,
        'review',
        {
          id: contextId,
          status: feedback.incomplete ? 'blocked' : 'complete',
          usage,
          ...(usage.runnerSessionPath
            ? {
                runnerSessionPath: usage.runnerSessionPath,
                runnerSessionCapturedAt: usage.measuredAt,
              }
            : {}),
          lastSignalAt: completedAt,
          reviewResultValidatedAt: feedback.incomplete ? undefined : completedAt,
          // Keep the immutable review input with validation until the pipeline row is written.
          deliveryBaselineRef: feedback.incomplete
            ? undefined
            : (reviewSnapshot.snapshot.headSha ?? undefined),
          ...(visualResult ? { pipelineVisualReviewResult: visualResult } : {}),
        },
        {
          guard: async () => {
            admit();
            return true;
          },
          mirrorIf: (slot) => slot.current_run_id === runId,
        },
      ),
    );
    await persistRunNow(getRun(runId)!, 'native reviewer result validated');
    if (feedback.incomplete) await settleReviewRoundNoVerdict(runId, roundId, 'no-feedback-file');
    else await recordReviewRoundVerdict(runId, roundId, context);
    await stopSettledReviewer(runId, contextId);
    // ADR-039 Amendment 10: this round's reviewer session is archived when the round settles.
    captureSessionAtEnd({ runId, contextId, vars, round: loopNumber });

    if (retained && context.runnerSessionId !== retained.runnerSessionId)
      throw new WarmReviewRefusal(
        'session-unavailable',
        'native delivery did not preserve the retained reviewer identity',
      );
    // A fallback's fresh session becomes the lineage's retained session.
    if (!feedback.incomplete && context.runnerSessionId)
      registerWarmReviewerSession({
        ...scope,
        effort: launchEffort,
        contextId,
        windowName: contextId,
        slotId: vars.slotId,
        runnerSessionId: context.runnerSessionId,
        runnerSessionPath: usage.runnerSessionPath ?? null,
        lastLoopNumber: loopNumber,
        lastReviewedHeadSha: reviewSnapshot.snapshot.headSha!,
      });
    const artifactPaths = [...reviewSnapshot.artifactPaths, ...persisted.artifactPaths];
    // A fallback reattached after a restart reports the fallback its context recorded.
    const recordedFallback = fallbackRecord ?? context.reviewFallback;
    const mode: ReviewMode = recordedFallback ? 'cold' : input.mode;
    return {
      ...feedback,
      validationDepth,
      mode,
      reviewId: lineage,
      reviewerSessionId: context.runnerSessionId,
      session: {
        mode,
        reviewId: lineage,
        continuity: mode === 'warm' ? 'resumed' : 'fresh',
        ...(retained
          ? { priorRunId: retained.runId, priorSessionId: retained.runnerSessionId }
          : mode === 'warm' && recovering
            ? { priorRunId: runId, priorSessionId: context.runnerSessionId ?? undefined }
            : {}),
        sessionId: context.runnerSessionId ?? undefined,
        ...(identity ? { repository: identity.repository, prNumber: identity.prNumber } : {}),
        lastReviewedHeadSha:
          mode === 'warm'
            ? (reviewSnapshot.snapshot.interdiff?.oldHeadSha ?? reviewSnapshot.snapshot.baseSha!)
            : reviewSnapshot.snapshot.headSha!,
        runner,
        model,
        effort: launchEffort,
        ...(recordedFallback ? { fallback: recordedFallback } : {}),
      },
      reviewSnapshot: reviewSnapshot.snapshot,
      usage,
      artifactPaths,
      taskProgressArtifactPath: persisted.taskProgressArtifactPath,
      startedAt,
      completedAt,
      timeline: [
        {
          kind: loopNumber > 1 ? 're-review' : 'review',
          loopNumber,
          runner,
          model,
          startedAt,
          completedAt,
          durationMs: durationBetween(startedAt, completedAt),
          verdict: feedback.verdict,
          unresolvedCount: feedback.verdict === 'pass' ? 0 : feedback.issues.length,
          artifactPaths,
        },
      ],
    };
  } catch (error) {
    context =
      getRun(runId)?.agentContexts?.find((candidate) => candidate.id === contextId) ?? context;
    const failure =
      error instanceof NativeReviewResumeFailure ||
      (context?.nativeCommandId && isUncertainReviewerOperation(error))
        ? error
        : await nativeReviewerFailure(error, async () => {
            admit();
            return readNativeWorkerSnapshot(runId, 'review', contextId);
          });
    primaryFailure = failure;
    const preserveUntouchedRetained =
      !claimedRetained &&
      !recovering &&
      !context?.nativeSession &&
      (isRecoverableReviewInfrastructureError(failure) ||
        isReviewerCapacityError(failure) ||
        isRecoverableReviewStartupError(failure));
    if (!preserveUntouchedRetained) {
      invalidateWarmReviewerSessions(runId, runner, lineage);
    }
    const run = getRun(runId);
    const currentRunActive =
      nativeReviewOperationIsCurrent() &&
      Boolean(run) &&
      !isTerminalRunStatus(run!.status) &&
      (run!.engineState?.generation ?? 0) === generation;
    let stopped = true;
    let stopConfirmed = false;
    let settledStopIntent:
      | import('../runners/native/stop-unconfirmed.js').ExpectedNativeStopIntent
      | null = null;
    if (
      (!isUncertainReviewerOperation(failure) || failure instanceof NativeReviewResumeFailure) &&
      context?.nativeSession &&
      currentRunActive
    ) {
      try {
        // Persist stop intent durably BEFORE sending host cancellation so a crash between
        // sending cancel and writing the step output still forces stop reconciliation on startup.
        let persistedIntent:
          | import('../runners/native/stop-unconfirmed.js').ExpectedNativeStopIntent
          | null = null;
        await withNativeReviewMutation(async () => {
          admit();
          persistedIntent = await markNativeWorkerStopUnconfirmed(runId, context!);
        });
        let cancelResult: { confirmed: boolean; generation?: string } | undefined;
        await withNativeReviewMutation(async () => {
          admit();
          cancelResult = await cancelNativeWorkerContext(runId, context!, {
            keepStopUnconfirmedMarker: true,
            ...(persistedIntent ? { expectedStopIntent: persistedIntent } : {}),
          });
        });
        const stopWasConfirmed = cancelResult === undefined ? true : cancelResult.confirmed;
        if (persistedIntent && !stopWasConfirmed) {
          throw new Error('reviewer stop confirmation did not settle the persisted stop intent');
        }
        stopConfirmed = true;
        const confirmedGeneration =
          cancelResult === undefined
            ? (
                persistedIntent as
                  | import('../runners/native/stop-unconfirmed.js').ExpectedNativeStopIntent
                  | null
              )?.generation
            : cancelResult.generation;
        settledStopIntent = persistedIntent
          ? {
              ...(persistedIntent as import('../runners/native/stop-unconfirmed.js').ExpectedNativeStopIntent),
              generation: confirmedGeneration,
            }
          : null;
      } catch (stopError) {
        stopped = false;
        primaryFailure = new AggregateError(
          [
            primaryFailure,
            new NativeWorkerOperationUncertainError(
              'stop',
              'reviewer process cleanup is unconfirmed',
              stopError,
              { contextId, leaseId: context.nativeSession?.leaseId },
            ),
          ],
          `${failure instanceof Error ? failure.message : String(failure)}; reviewer process cleanup is unconfirmed`,
          { cause: primaryFailure },
        );
      }
    }
    if (
      failure instanceof NativeReviewResumeFailure &&
      currentRunActive &&
      (stopConfirmed || !context?.nativeSession)
    ) {
      failure.fallbackAuthorized = true;
    }
    if (context && currentRunActive) {
      try {
        const latestStatus =
          (context.nativeCommandId || !stopped) && isUncertainReviewerOperation(primaryFailure)
            ? 'waiting'
            : isTerminalReviewArtifactError(failure)
              ? 'blocked'
              : 'failed';
        await withNativeReviewMutation(async () => {
          await markAgentContextStatus(runId, 'review', latestStatus, { id: contextId });
        });
      } catch (recordError) {
        primaryFailure = new AggregateError(
          [primaryFailure, recordError],
          `${String(primaryFailure)}; reviewer status recording also failed: ${String(recordError)}`,
          { cause: primaryFailure },
        );
      }
    }
    // A warm continuation stopped cleanly (inactivity, a missing signal, a failed command) keeps
    // its lineage: the next warm round resumes this conversation from the last verdict instead
    // of a cold review of the whole change (961d55d3). The verdict's head, loop and artifacts
    // stay those of `retained`; only the session holder is this context.
    if (
      stopConfirmed &&
      retained &&
      context?.runnerSessionId === retained.runnerSessionId &&
      !(failure instanceof NativeReviewResumeFailure) &&
      !isTerminalReviewArtifactError(failure) &&
      nativeReviewOperationIsCurrent() &&
      run &&
      !isTerminalRunStatus(run.status) &&
      (run.engineState?.generation ?? 0) === generation
    )
      registerWarmReviewerSession({ ...retained, runId, contextId, windowName: contextId });
    // Failed/no-verdict conversations still consumed tokens. Capture only a settled,
    // current binding; an uncertain or superseded attempt remains an offline repair.
    if (
      stopped &&
      !isUncertainReviewerOperation(failure) &&
      context?.nativeSession &&
      context.runnerSessionId &&
      nativeReviewOperationIsCurrent()
    ) {
      try {
        const captured = context;
        const usage =
          measuredUsage ??
          (await extractNativeAgentSessionUsage({
            vars,
            runner,
            runnerSessionId: captured.runnerSessionId ?? null,
            runnerSessionPath: captured.runnerSessionPath,
            nativeSession: captured.nativeSession,
            usageWindow: nativeRunUsageWindow(admit(), {
              runner,
              runnerSessionId: captured.runnerSessionId,
              startedAt:
                captured.nativeSession?.launchRequestedAt ?? captured.startedAt ?? startedAt,
            }),
          }));
        await withNativeReviewMutation(() =>
          upsertAgentContext(
            runId,
            'review',
            { id: contextId },
            {
              guard: async () => {
                admit();
                return true;
              },
              resolvePatch: (current) =>
                current &&
                current.runnerSessionId === captured.runnerSessionId &&
                current.nativeSession?.sessionId === captured.nativeSession?.sessionId &&
                current.nativeSession?.leaseId === captured.nativeSession?.leaseId &&
                current.nativeSession?.generation === captured.nativeSession?.generation
                  ? { usage: preferSessionUsage(current.usage, usage) }
                  : null,
              mirrorIf: (slot) => slot.current_run_id === runId,
            },
          ),
        );
        await persistRunNow(getRun(runId)!, 'native reviewer failure usage captured');
      } catch {
        // Supporting accounting must not replace the original lifecycle failure.
      }
    }
    // Every end here is no-verdict, a superseded attempt included (ADR-063 Amendment 2).
    // An uncertain launch or delivery may still be running a reviewer; its round
    // counts until recovery settles it.
    try {
      // A resume that never started continues as the fallback under this receipt.
      if (
        stopped &&
        !isUncertainReviewerOperation(failure) &&
        !(failure instanceof NativeReviewResumeFailure)
      ) {
        await settleReviewRoundNoVerdict(
          runId,
          roundId,
          failure instanceof Error ? failure.message : String(failure),
        );
        if (settledStopIntent && stopConfirmed && context?.nativeSession) {
          await clearNativeWorkerStopUnconfirmed(runId, context, {
            expectedIntent: settledStopIntent,
          });
        }
      }
    } catch (settleError) {
      // An unsettled receipt still counts, which fails closed. The reviewer's own
      // failure keeps its type so relaunch and cleanup still recognize it.
      console.warn(
        `[review] ${runId.slice(0, 8)}: no-verdict settlement failed: ${String(settleError)}`,
      );
    }
    throw primaryFailure;
  } finally {
    completionWake?.stop();
    await finishReviewCleanup(primaryFailure, [
      () => progress?.stop(),
      () => unwatchContext(vars.slotId, contextId, { expectedRunId: runId }),
      async () => {
        if (!activeTaskSet || !nativeReviewOperationIsCurrent()) return;
        await withNativeReviewMutation(async () => {
          const run = admit();
          if (run.activeTaskFile !== taskMdPath) return;
          clearRunActiveTaskFile(runId, taskMdPath);
          await restoreWorkerChecklistTargetFromSlot(vars, taskDir, {
            flowType: run.flowType,
            mode: run.mode,
          });
        });
      },
    ]);
  }
}
