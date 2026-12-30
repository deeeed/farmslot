import { randomUUID } from 'node:crypto';

import {
  PipelineSteps as PS,
  primaryRoleForFlow,
  retainedWorkerLifetimeSessions,
  type Run,
  type RunDecision,
  type RunReplayStepParams,
  supersedePendingResultDecisions,
} from '@farmslot/protocol';
import { pipelineReviewReceipts } from '@farmslot/review-dispatch';

import { lineageContextForRun } from '../../../review/session-mode.js';
import { retainedMaintenanceStepOutputs } from '../../../run-engine/branch-maintenance.js';
import { answerWorkerLeftRunningCards } from '../../../run-engine/worker-left-running.js';
import { recordReplayedFailures } from '../../../run-traces/output.js';
import { normalizeRunner, runnerDefaultModel } from '../../../runners/registry.js';
import { clearedRunnerSessionContextPatch } from '../../../runners/session-record.js';
import {
  fallbackProfileSwitchAuthorization,
  getRun,
  updateRun,
  updateRunStep,
} from '../../../runs/store.js';
import { mergeRunSessionReceipts } from '../../../runtime/agent-session-rows.js';
import { parseStrictIsoMs } from '../../../tasks/worker-signals.js';

import {
  type CancelledReplaySoftLock,
  verifyAndRenewCancelledReplaySoftLock,
} from './cancelled-soft-lock.js';
import {
  activeReviewFixTaskFile,
  decisionOwningStepIndex,
  freshDispatchEngineStateForReplay,
  partitionReplayGateDecisions,
  replayGateReceipts,
  resetPublishGateApprovalForReplay,
  retainReplayLifetimeUsage,
  reviewFixChargeForReplay,
} from './state-helpers.js';
import {
  activeStatusForReplayStep,
  assertReplayOwnsRun,
  type ReplayPlan,
  type RunReplayStepHooks,
} from './types.js';

export interface CommitReplayStateInput {
  params: RunReplayStepParams;
  existing: Run;
  plan: ReplayPlan;
  hooks: RunReplayStepHooks;
  ownedGeneration: number;
  replayTaskFile: string | null;
  blockedFixTaskFile: string | undefined;
  supersededGateAudit: RunDecision[];
  replaysCompletionOrGate: boolean;
  replaysPostGate: boolean;
  replaysTaskGeneration: boolean;
  softLock: CancelledReplaySoftLock;
  assertNativeReplayCurrent: () => void;
}

function applyReviewWorkspaceReplayOutputs(
  runId: string,
  existing: Run,
  replayStepName: string,
): void {
  if (existing.reviewWorkspace && replayStepName === PS.MONITOR) {
    const monitor = getRun(runId)?.steps.find((step) => step.name === PS.MONITOR);
    updateRunStep(runId, PS.MONITOR, {
      outputs: { ...monitor?.outputs, reviewArtifactReplay: true },
    });
  }
  if (existing.reviewWorkspace && replayStepName === PS.DISPATCH) {
    updateRun(runId, {
      reviewWorkspace: { ...existing.reviewWorkspace, executionStoppedAt: undefined },
    });
    const priorRetained = existing.steps.find((step) => step.name === PS.DISPATCH)?.outputs
      ?.retainedReviewResume;
    const dispatch = getRun(runId)?.steps.find((step) => step.name === PS.DISPATCH);
    const reviewContext = existing.agentContexts?.find((entry) => entry.id === 'review');
    const unfinishedNativeLaunch =
      existing.transport === 'native' &&
      (!reviewContext?.nativeSession ||
        (!reviewContext.nativeSession.acceptedAt && !reviewContext.nativeSession.closedAt));
    updateRunStep(runId, PS.DISPATCH, {
      outputs: {
        ...dispatch?.outputs,
        retainedReviewResume: unfinishedNativeLaunch
          ? priorRetained
          : {
              commandId: randomUUID(),
              requestedAt: new Date().toISOString(),
              reason: existing.error ?? 'Operator requested continuation of this retained review.',
            },
      },
    });
    const monitor = getRun(runId)?.steps.find((step) => step.name === PS.MONITOR);
    updateRunStep(runId, PS.MONITOR, {
      outputs: { ...monitor?.outputs, reviewArtifactReplay: undefined },
    });
  }
}

function replayStepInputs(plan: ReplayPlan, stepName: string): Record<string, unknown> | undefined {
  if (stepName !== PS.REVIEW || !plan.replayReviewSelection) return undefined;
  return {
    reviewSelection: plan.replayReviewSelection,
    ...(plan.adoptedReviewer
      ? {
          adoptReviewerContextId: plan.adoptedReviewer.id,
          adoptReviewerLeaseId: plan.adoptedReviewer.nativeSession?.leaseId,
        }
      : {}),
    ...(plan.reviewFallback ? { freshSessionReason: plan.reviewFallback.reason } : {}),
    ...(plan.rereviewOfContextId ? { rereviewOfContextId: plan.rereviewOfContextId } : {}),
  };
}

/**
 * Reset target and subsequent steps, partition decisions, reset metrics and
 * agent contexts, record replayed failures and usage receipts, and apply the
 * revived run state prior to durable persistence.
 */
export function commitReplayState(input: CommitReplayStateInput): void {
  const {
    params,
    existing,
    plan,
    hooks,
    ownedGeneration,
    replayTaskFile,
    blockedFixTaskFile,
    supersededGateAudit,
    replaysCompletionOrGate,
    replaysPostGate,
    replaysTaskGeneration,
    softLock,
    assertNativeReplayCurrent,
  } = input;

  const replaysWorkerLaunch =
    plan.targetIdx >= 0 &&
    plan.prepareIdx >= 0 &&
    plan.dispatchIdx >= 0 &&
    plan.targetIdx >= plan.prepareIdx &&
    plan.targetIdx <= plan.dispatchIdx;

  // The old step outputs identify the retained worker and may hold the only review receipt.
  const stepIdx = existing.steps.indexOf(plan.step);
  const beforeReset = getRun(params.runId) ?? existing;
  const resetSteps = beforeReset.steps.slice(stepIdx);
  const replayLifetimeSessions = resetSteps.some(({ name }) => name === PS.DISPATCH)
    ? retainedWorkerLifetimeSessions(beforeReset)
    : undefined;
  const beforeResetUsage = replayLifetimeSessions
    ? retainReplayLifetimeUsage(beforeReset, replayLifetimeSessions)
    : beforeReset.sessionUsage;
  const replayReviewReceipts = pipelineReviewReceipts({ id: beforeReset.id, steps: resetSteps });
  if (replayReviewReceipts.length || beforeResetUsage !== beforeReset.sessionUsage)
    updateRun(params.runId, {
      sessionUsage: replayReviewReceipts.length
        ? mergeRunSessionReceipts(beforeResetUsage ?? [], replayReviewReceipts)
        : beforeResetUsage,
    });

  // Reset this step and all subsequent steps to pending
  for (let i = stepIdx; i < existing.steps.length; i++) {
    updateRunStep(params.runId, existing.steps[i].name, {
      status: 'pending',
      startedAt: undefined,
      completedAt: undefined,
      durationMs: undefined,
      inputs: replayStepInputs(plan, existing.steps[i].name),
      outputs: retainedMaintenanceStepOutputs(existing.steps[i].name, existing.steps[i].outputs),
      detail: undefined,
    });
  }

  // This generation's pending dispatch owns the activation intent. Ordinary
  // replay clears step inputs above, so preservation cannot leak into a new prepare.
  if (hooks.preserveDispatchBaseline && existing.worktreeHeadAtDispatch)
    updateRunStep(params.runId, PS.DISPATCH, {
      inputs: { activationDispatchBaseline: existing.worktreeHeadAtDispatch },
    });

  // Clear decisions when replaying the completion/gate path so stale CI/review
  // decisions do not short-circuit or re-block it. Preserve resolved human-gate
  // approvals when replaying post-gate steps (finalize/ci-watch).
  const { retained: clearedDecisions, retiringGates } = partitionReplayGateDecisions(
    existing.decisions,
    supersededGateAudit,
    replaysTaskGeneration
      ? () => false
      : replaysCompletionOrGate
        ? (decision) => decision.payload?.kind === 'output-review'
        : replaysPostGate
          ? undefined
          : (decision) => {
              if (decision.resolvedAt) return false;
              // Keep unresolved decisions belonging to earlier steps or an unknown owner.
              const owner = decisionOwningStepIndex(decision.type, plan.flowSteps);
              return owner < 0 || owner < plan.targetIdx;
            },
  );

  // Reset run status, clear error and stale outcome
  const {
    outcome: _outcome,
    disposition: _disposition,
    terminalEvidence: _terminalEvidence,
    durationMs: _durationMs,
    costEstimate: _costEstimate,
    sessionTurns: _sessionTurns,
    sessionInputTokens: _sessionInputTokens,
    sessionOutputTokens: _sessionOutputTokens,
    sessionCacheCreation: _sessionCacheCreation,
    sessionCacheRead: _sessionCacheRead,
    sessionTotalTokens: _sessionTotalTokens,
    actualModel: _actualModel,
    ...metricsWithoutTerminalOutcome
  } = existing.metrics;
  const resetTerminalOutcome =
    plan.targetIdx >= 0 && plan.monitorIdx >= 0 && plan.targetIdx <= plan.monitorIdx;
  const runnerChanged =
    plan.hasWorkerRunnerOverride && plan.replayRunner !== normalizeRunner(existing.metrics.runner);
  const replayMetrics =
    replaysWorkerLaunch || runnerChanged
      ? {
          ...metricsWithoutTerminalOutcome,
          nudgeCount: 0,
          runnerSessionId: null,
          runnerSessionPath: null,
        }
      : { ...metricsWithoutTerminalOutcome };
  const resetOutcomeMetrics = resetTerminalOutcome
    ? replayMetrics
    : {
        ...replayMetrics,
        ...(_outcome !== undefined ? { outcome: _outcome } : {}),
        ...(_disposition !== undefined ? { disposition: _disposition } : {}),
        ...(_terminalEvidence !== undefined ? { terminalEvidence: _terminalEvidence } : {}),
      };
  const baseResetMetrics = plan.hasWorkerRunnerOverride
    ? {
        ...resetOutcomeMetrics,
        runner: plan.replayRunner,
        model: plan.replayModel ?? runnerDefaultModel(plan.replayRunner),
        ...(runnerChanged ? { providerAccountLabel: null } : {}),
      }
    : resetOutcomeMetrics;
  const resetMetrics =
    hooks.providerAccountLabel !== undefined
      ? { ...baseResetMetrics, providerAccountLabel: hooks.providerAccountLabel }
      : baseResetMetrics;

  const latestAgentContexts = getRun(params.runId)?.agentContexts ?? existing.agentContexts;
  const resetAgentContextsBase = plan.hasWorkerRunnerOverride
    ? latestAgentContexts?.map((context) =>
        context.role === primaryRoleForFlow(existing.flowType)
          ? {
              ...context,
              runner: plan.replayRunner,
              model: plan.replayModel ?? runnerDefaultModel(plan.replayRunner),
              // Spreading the old context would otherwise carry its capture
              // timestamp onto a session the runner override discards.
              ...clearedRunnerSessionContextPatch(),
            }
          : context,
      )
    : latestAgentContexts;
  const replaySignal = plan.adoptedTaskSignal ?? plan.blockedAttempt;
  const resetAgentContexts = replaySignal
    ? resetAgentContextsBase?.map((context) => {
        if (context.role !== primaryRoleForFlow(existing.flowType)) return context;
        const contextSignalAt = parseStrictIsoMs(context.lastSignalAt);
        const replaySignalAt = parseStrictIsoMs(replaySignal.timestamp);
        const newerContextSignal =
          contextSignalAt !== null && replaySignalAt !== null && contextSignalAt > replaySignalAt;
        return {
          ...context,
          status: 'working' as const,
          completedAt: undefined,
          lastSignalAt: newerContextSignal ? context.lastSignalAt : replaySignal.timestamp,
          signalAttemptId: newerContextSignal ? context.signalAttemptId : replaySignal.attemptId,
        };
      })
    : resetAgentContextsBase;

  const attemptCount =
    (existing.recoveryAttempts ?? []).filter(
      (attempt) =>
        attempt.stepName === plan.replayStepName && attempt.triggeredBy === plan.triggeredBy,
    ).length + 1;
  const attempt = {
    id: randomUUID(),
    attempt: attemptCount,
    stepName: plan.replayStepName,
    startedAt: new Date().toISOString(),
    status: 'started' as const,
    triggeredBy: plan.triggeredBy,
    ...(params.intelligenceActionId ? { intelligenceActionId: params.intelligenceActionId } : {}),
  };
  const proposalStatus =
    plan.triggeredBy === 'auto-recovery'
      ? ('auto-in-progress' as const)
      : ('manual-in-progress' as const);
  const currentBeforeReplayUpdate = getRun(params.runId) ?? existing;
  const activeFixTaskFile =
    plan.targetIdx >= 0 && plan.reviewIdx >= 0 && plan.targetIdx >= plan.reviewIdx
      ? (activeReviewFixTaskFile(currentBeforeReplayUpdate) ??
        (plan.targetIdx === plan.reviewIdx ? blockedFixTaskFile : undefined))
      : undefined;
  let engineStateForReplay = freshDispatchEngineStateForReplay(
    replaysCompletionOrGate
      ? resetPublishGateApprovalForReplay(
          currentBeforeReplayUpdate.engineState,
          // Recovery re-enters a gate it did not finish; the reviews still planned for it stand.
          Boolean(activeFixTaskFile) || plan.triggeredBy === 'auto-recovery',
        )
      : currentBeforeReplayUpdate.engineState,
    params.freshDispatch || plan.nativeFreshRestart,
  );
  if (plan.replayStepName === PS.REVIEW && engineStateForReplay) {
    engineStateForReplay = {
      ...engineStateForReplay,
      reviewFullInputsAtLaunch: undefined,
      reviewFixInputsAtLaunch: undefined,
      reviewFixRetry: reviewFixChargeForReplay(engineStateForReplay, activeFixTaskFile),
    };
  }
  // Explicit review retry consumes the operator hold; restart must observe its new reviewer.
  if (plan.replayStepName === PS.REVIEW && engineStateForReplay?.publishGate?.reviewRecovery) {
    engineStateForReplay = {
      ...engineStateForReplay,
      publishGate: { ...engineStateForReplay.publishGate, reviewRecovery: undefined },
    };
  }

  verifyAndRenewCancelledReplaySoftLock(
    currentBeforeReplayUpdate,
    existing,
    params.runId,
    softLock,
  );
  assertReplayOwnsRun(params.runId, ownedGeneration, plan.startedFromDone);
  assertNativeReplayCurrent();
  // ADR-039 Amendment 10: the infra failures this replay resets survive in the attempt log.
  recordReplayedFailures(
    params.runId,
    plan.replayStepName,
    plan.flowSteps?.slice(plan.targetIdx) ?? [],
  );
  const gateReceipts = replayGateReceipts(params.runId, retiringGates);
  const retainedUsage = replayLifetimeSessions
    ? retainReplayLifetimeUsage(currentBeforeReplayUpdate, replayLifetimeSessions)
    : currentBeforeReplayUpdate.sessionUsage;
  updateRun(
    params.runId,
    {
      status: activeStatusForReplayStep(plan.replayStepName),
      ...(gateReceipts.length || retainedUsage !== currentBeforeReplayUpdate.sessionUsage
        ? {
            sessionUsage: mergeRunSessionReceipts(retainedUsage ?? [], gateReceipts),
          }
        : {}),
      error: undefined,
      completedAt: undefined,
      replayStartedAt: attempt.startedAt,
      // The earlier attempt's release does not describe the slot this replay holds.
      slotRelease: undefined,
      taskFile: replayTaskFile,
      // An explicit replay of task generation is the operator's request to
      // render the currently configured template. Keeping the old selection
      // makes writeTask reject the very template change the replay is meant to
      // recover. Other replay entry points preserve the frozen selection.
      ...(replaysTaskGeneration
        ? { executionTemplate: undefined, templateProvenance: undefined }
        : {}),
      // A replay ends a held run's result decision (ADR-065 Amendment 7): it
      // either settles the run or holds it again with a fresh one.
      // The replay also answers a "worker left running" card (F328).
      decisions: answerWorkerLeftRunningCards(
        supersedePendingResultDecisions(clearedDecisions, new Date().toISOString()),
        new Date().toISOString(),
      ),
      // Replay keeps resolved CI decisions, so an operator hold would survive it.
      // Re-running ci-watch is the operator handing the PR back to automation.
      ...(existing.ciWatchState &&
      plan.flowSteps.indexOf(PS.CI_WATCH) >= 0 &&
      plan.targetIdx <= plan.flowSteps.indexOf(PS.CI_WATCH)
        ? {
            ciWatchState: {
              ...existing.ciWatchState,
              holdReleasedAt: new Date().toISOString(),
            },
          }
        : {}),
      ...(existing.reviewWorkspace && plan.replayStepName === PS.HUMAN_GATE
        ? {
            reviewAutoFinish: false,
            ...(existing.prWork?.review
              ? {
                  prWork: {
                    ...existing.prWork,
                    review: {
                      ...existing.prWork.review,
                      options: { ...existing.prWork.review.options, autoFinish: false },
                    },
                  },
                }
              : {}),
          }
        : {}),
      ...(resetTerminalOutcome ? { reviewResult: undefined } : {}),
      engineState: engineStateForReplay,
      ...(plan.replaySession
        ? {
            reviewMode: 'warm',
            reviewContext: {
              reviewLineages: [lineageContextForRun(existing, plan.replaySession.reviewId)],
            },
          }
        : {}),
      metrics: resetMetrics,
      ...(hooks.updateNativeProfile ? { nativeProfile: hooks.nativeProfile } : {}),
      ...(plan.clearReplayEffort ? { effort: undefined } : {}),
      agentContexts: resetAgentContexts,
      monitorState: undefined,
      activeTaskFile: activeFixTaskFile,
      recoveryProposal: {
        status: proposalStatus,
        proposalId: params.intelligenceActionId,
        generation: ownedGeneration,
      },
      recoveryAttempts: [...(existing.recoveryAttempts ?? []), attempt],
    },
    hooks.updateNativeProfile ? fallbackProfileSwitchAuthorization : undefined,
  );
  applyReviewWorkspaceReplayOutputs(params.runId, existing, plan.replayStepName);
}
