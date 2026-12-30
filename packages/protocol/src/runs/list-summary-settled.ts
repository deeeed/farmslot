// runs/list-summary-settled.ts — the smallest form of a `run.list` summary row.
//
// Almost every run in a long list is over. Nothing about it is timed, waited on, retried or
// recovered any more, so its row keeps what identifies it, how each step ended and what it links
// to. A failed or blocked run keeps the whole summary row: lists explain and recover those.
import { workerRoleForFlow } from '../agents/roles.js';
import type { AgentContextStatus, NativeWorkerSessionBinding } from '../contracts/agents.js';
import {
  PipelineSteps,
  type ReviewSessionTrace,
  type ReviewStatus,
  type RunStatus,
} from '../contracts/runs.js';

import { CI_SNAPSHOT_TRIM_KEY } from './ci-decision-context.js';
import type {
  RunListAgentContext,
  RunListDecisionPayload,
  RunListEngineState,
  RunListRow,
} from './list-row.js';
import { reviewRetryCount, reviewRoundSettlementsForRun } from './review-retries.js';

const SETTLED_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>(['done', 'cancelled']);

/** Whether a run's summary row is served in its settled form. */
export function isSettledListStatus(status: RunStatus): boolean {
  return SETTLED_STATUSES.has(status);
}

/** A trimmed decision payload names only the values whose absence a view tells from "none". */
const SETTLED_PAYLOAD_TRIM_KEYS: ReadonlySet<string> = new Set([
  'prPackage',
  'lineComments',
  CI_SNAPSHOT_TRIM_KEY,
]);

/** Step outputs only a run in progress is read for: waits, CI polling, prompts and fix progress. */
const LIVE_OUTPUT_KEYS: ReadonlySet<string> = new Set([
  'actionableBotCommentCount',
  'checkSummary',
  'contextId',
  'failedChecks',
  'failedNames',
  'fixInProgress',
  'fixProgress',
  'gatePrerequisiteDiscardedAt',
  'nativeWorkerOperationUncertain',
  'nextPollAt',
  'phase',
  'progressTimeoutAt',
  'promptDeliveryUncertain',
  'reviewerContextId',
  'totalTimeoutAt',
  'workerSignal',
]);

/** Whether the row says elsewhere what this output says. */
function repeatsRow(run: RunListRow, step: string, key: string): boolean {
  switch (key) {
    case 'selectedSlot':
      return Boolean(run.slotId);
    case 'runner':
    case 'model':
      return Boolean(run.metrics.runner && run.metrics.model);
    case 'diffStat':
      return Boolean(run.evidenceSummary?.diffStat);
    case 'reason':
      // Only the monitor's reason tells how the run ended; the others explain a wait.
      return step !== PipelineSteps.MONITOR;
    default:
      return false;
  }
}

function settledSteps(run: RunListRow): RunListRow['steps'] {
  // A replay of a cancelled run starts from the last step that started.
  const keepsStart = run.status === 'cancelled';
  return run.steps.map(({ name, status, durationMs, startedAt, detail, outputs }) => {
    const kept = Object.entries(outputs ?? {}).filter(
      ([key]) => !LIVE_OUTPUT_KEYS.has(key) && !repeatsRow(run, name, key),
    );
    return {
      name,
      status,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(keepsStart && startedAt !== undefined ? { startedAt } : {}),
      ...(detail !== undefined ? { detail } : {}),
      ...(kept.length ? { outputs: Object.fromEntries(kept) } : {}),
    };
  });
}

function settledDecisions(run: RunListRow): RunListRow['decisions'] {
  return run.decisions.map(({ payload, payloadTrimmed, context: _context, ...decision }) => {
    const named = payloadTrimmed?.filter((key) => SETTLED_PAYLOAD_TRIM_KEYS.has(key));
    return {
      ...decision,
      ...(payload ? { payload: { kind: payload.kind } as RunListDecisionPayload } : {}),
      ...(named?.length ? { payloadTrimmed: named } : {}),
    };
  });
}

/** What a later review of the same PR continues from (`reviewLineagesForRun`). */
function lineageTrace(trace: ReviewSessionTrace | undefined): ReviewSessionTrace | undefined {
  if (!trace?.reviewId || !trace.sessionId || !trace.lastReviewedHeadSha) return undefined;
  const { mode, continuity, reviewId, sessionId, lastReviewedHeadSha, repository, prNumber } =
    trace;
  return {
    mode,
    continuity,
    reviewId,
    sessionId,
    lastReviewedHeadSha,
    ...(repository !== undefined ? { repository } : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
  };
}

function settledReview(review: ReviewStatus): ReviewStatus {
  // A request that ran no session of its own still continues its last attempt's.
  const session = [review, ...[...(review.attempts ?? [])].reverse()]
    .map((result) => lineageTrace(result.session))
    .find((trace) => trace !== undefined);
  const { maxRetries, maxRetriesExhausted, stale } = review;
  const retryCount = reviewRetryCount(review);
  return {
    id: review.id,
    ...(review.source !== undefined ? { source: review.source } : {}),
    runner: review.runner,
    model: review.model,
    mode: review.mode,
    loopNumber: review.loopNumber,
    verdict: review.verdict,
    unresolvedCount: review.unresolvedCount,
    ...(retryCount ? { retryCount } : {}),
    ...(maxRetries !== undefined ? { maxRetries } : {}),
    ...(maxRetriesExhausted !== undefined ? { maxRetriesExhausted } : {}),
    ...(stale !== undefined ? { stale } : {}),
    ...(session ? { session } : {}),
  };
}

function settledEngineState(state: RunListEngineState): RunListEngineState {
  const { publishGate, evalExperiment, intelligenceAuditDegraded, operatorForceCompleted } = state;
  return {
    ...(evalExperiment ? { evalExperiment } : {}),
    ...(intelligenceAuditDegraded !== undefined ? { intelligenceAuditDegraded } : {}),
    ...(operatorForceCompleted !== undefined ? { operatorForceCompleted } : {}),
    ...(publishGate
      ? {
          publishGate: {
            ...(publishGate.humanPublicationAdoption
              ? { humanPublicationAdoption: publishGate.humanPublicationAdoption }
              : {}),
            ...(publishGate.publicationStatus
              ? { publicationStatus: publishGate.publicationStatus }
              : {}),
            ...(publishGate.prNumber ? { prNumber: publishGate.prNumber } : {}),
            ...(publishGate.reviewPolicy ? { reviewPolicy: publishGate.reviewPolicy } : {}),
            ...(publishGate.reviewSequence?.length
              ? { reviewSequence: publishGate.reviewSequence }
              : {}),
            ...(publishGate.reviews ? { reviews: publishGate.reviews.map(settledReview) } : {}),
          },
        }
      : {}),
  };
}

/** Enough to open the conversation: which session, on which node, under which lease. */
function settledNativeSession(binding: NativeWorkerSessionBinding): NativeWorkerSessionBinding {
  const { sessionId, executionNodeId, ownerPrincipalId, leaseId, commandId } = binding;
  return {
    sessionId,
    executionNodeId,
    ownerPrincipalId,
    leaseId,
    commandId,
    ...(binding.generation !== undefined ? { generation: binding.generation } : {}),
    ...(binding.closedAt !== undefined ? { closedAt: binding.closedAt } : {}),
    ...(binding.releasedAt !== undefined ? { releasedAt: binding.releasedAt } : {}),
  };
}

/** A context its run ended without closing: lists still show it as open. */
const ENDED_CONTEXT_STATUSES: ReadonlySet<AgentContextStatus> = new Set<AgentContextStatus>([
  'complete',
  'failed',
  'idle',
]);

/** The worker's reasoning effort, as `runWorkerEffort` reads it. */
function settledEffort(context: RunListAgentContext): Partial<RunListAgentContext> {
  const { reasoningReceipt, runnerSessionId, startedAt, attemptStartedAt } = context;
  const effort = context.effort ?? context.nativeSession?.effort;
  return {
    ...(effort ? { effort } : {}),
    ...(reasoningReceipt
      ? {
          reasoningReceipt,
          runnerSessionId,
          ...(startedAt !== undefined ? { startedAt } : {}),
          ...(attemptStartedAt !== undefined ? { attemptStartedAt } : {}),
        }
      : {}),
  };
}

/**
 * The contexts a finished run is opened by or was left with, and its reviewers when one of them
 * failed: that attempt stays on the pipeline with its reason, beside the one that replaced it.
 */
function settledAgentContexts(
  run: RunListRow,
  contexts: readonly RunListAgentContext[],
  explainsFailure: boolean,
): RunListAgentContext[] {
  // A flow this build does not know has no worker role of its own.
  const worker = workerRoleForFlow(run.flowType);
  const owners = new Set(contexts.map(({ nativeSessionOwner }) => nativeSessionOwner?.contextId));
  return contexts.flatMap((context) => {
    const { nativeSession, nativeSessionOwner, reviewFallback } = context;
    const leftOpen = !ENDED_CONTEXT_STATUSES.has(context.status);
    const opens =
      leftOpen || context.role === worker || context.role === 'primary' || owners.has(context.id);
    const explains = leftOpen || (explainsFailure && context.role === 'review');
    if (!opens && !explains) return [];
    return {
      id: context.id,
      label: context.label,
      role: context.role,
      status: context.status,
      slotId: context.slotId,
      runId: context.runId,
      runner: context.runner,
      model: context.model,
      ...(explains
        ? {
            ...(context.reviewId !== undefined ? { reviewId: context.reviewId } : {}),
            ...(context.reviewLoopNumber !== undefined
              ? { reviewLoopNumber: context.reviewLoopNumber }
              : {}),
            ...(context.startedAt !== undefined ? { startedAt: context.startedAt } : {}),
            ...(context.attemptStartedAt !== undefined
              ? { attemptStartedAt: context.attemptStartedAt }
              : {}),
            ...(context.completedAt !== undefined ? { completedAt: context.completedAt } : {}),
            ...(context.error !== undefined ? { error: context.error } : {}),
            ...(reviewFallback ? { reviewFallback } : {}),
          }
        : {}),
      ...(context.role === worker ? settledEffort(context) : {}),
      ...(opens && nativeSessionOwner ? { nativeSessionOwner } : {}),
      ...(opens && nativeSession ? { nativeSession: settledNativeSession(nativeSession) } : {}),
    };
  });
}

function settledMetrics(metrics: RunListRow['metrics']): RunListRow['metrics'] {
  /* eslint-disable @typescript-eslint/no-unused-vars -- each names what a finished row leaves out */
  const {
    runnerSessionId,
    runnerSessionPath,
    runnerSessionArchive,
    reviewChainUsageTotal,
    terminalEvidence,
    providerAccountLabel,
    nudgeTimeoutCount,
    sessionCacheCreation,
    sessionCacheRead,
    sessionInputTokens,
    sessionOutputTokens,
    sessionToolCalls,
    sessionToolCallsBeforeFirstMark,
    sessionTotalTokens,
    sessionUsageError,
    sessionUsageScope,
    ...kept
  } = metrics;
  /* eslint-enable @typescript-eslint/no-unused-vars */
  return kept;
}

function settledRepeatReview(
  context: NonNullable<RunListRow['repeatReviewContext']>,
): NonNullable<RunListRow['repeatReviewContext']> {
  const { currentMetrics: _metrics, session, ...kept } = context;
  return {
    ...kept,
    unresolvedFindings: [],
    artifactRefs: [],
    farmslotEvidenceRefs: [],
    ...(session
      ? {
          session: {
            mode: session.mode,
            continuity: session.continuity,
            ...(session.refusalReason !== undefined
              ? { refusalReason: session.refusalReason }
              : {}),
            ...lineageTrace(session),
          },
        }
      : {}),
  };
}

/** A published review is told by its receipt; what was to be published no longer matters. */
function settledPublication(
  publication: NonNullable<RunListRow['reviewPublication']>,
): NonNullable<RunListRow['reviewPublication']> {
  if (publication.receipt?.state !== 'published') return publication;
  const { viewedFiles: _files, bodySha256: _body, ...receipt } = publication.receipt;
  return { receipt, checkedAt: publication.checkedAt };
}

function settledWorkspace(
  workspace: NonNullable<RunListRow['reviewWorkspace']>,
): NonNullable<RunListRow['reviewWorkspace']> {
  /* eslint-disable @typescript-eslint/no-unused-vars -- each names what a finished row leaves out */
  const {
    abandonedNativeStates,
    continuedFrom,
    executionStoppedAt,
    retainedAt,
    retainedUntil,
    retentionDays,
    reviewTask,
    support,
    ...kept
  } = workspace;
  /* eslint-enable @typescript-eslint/no-unused-vars */
  return kept;
}

/** The settled form of a finished run's summary row. */
export function settledSummaryRow(row: RunListRow): RunListRow {
  /* eslint-disable @typescript-eslint/no-unused-vars -- each names what a finished row leaves out */
  const {
    activeTaskFile,
    allowedSlots,
    analyticsEmittedAt,
    ciWatchState,
    createdByPrincipalGeneration,
    decisionHistoryCount,
    executionTemplateId,
    finalHead,
    grade,
    liveSessionUsage,
    mergeSha,
    monitorState,
    pipelineReview,
    prHead,
    prState,
    prepareArtifact,
    preWorkBaseSha,
    queuedAt,
    recordedEvidenceContractVersion,
    recoveryAttempts,
    releasedCheckout,
    requestedByPrincipalGeneration,
    requestedByPrincipalId,
    requestedSlotId,
    reviewAutoFinish,
    reviewWorkspaceCleanupError,
    slotTeardownSkipped,
    startRef,
    worktreeHeadAtDispatch,
    reviewRoundSettlements,
    output,
    repeatReviewContext,
    reviewPublication,
    reviewWorkspace,
    ...kept
  } = row;
  /* eslint-enable @typescript-eslint/no-unused-vars */
  // The rounds tell why a reviewer attempt failed, and the live plan counts them (`round 1/5`).
  const explainsFailure = Boolean(
    row.agentContexts?.some(({ role, status }) => role === 'review' && status === 'failed'),
  );
  // Settled here: an older run's verdicts are read from the reviewer contexts dropped below.
  const settlements =
    explainsFailure || row.reviewRoundAdmissions?.length
      ? reviewRoundSettlementsForRun(row)
      : undefined;
  const experiment = row.engineState?.evalExperiment;
  return {
    ...kept,
    // A finished run whose last document was not its task says which one it was.
    ...(activeTaskFile && activeTaskFile !== row.taskFile ? { activeTaskFile } : {}),
    ...(grade
      ? {
          grade: { difficulty: grade.difficulty, modelRecommendation: grade.modelRecommendation },
        }
      : {}),
    // Eval trials are matched by the base they started from.
    ...(startRef && experiment && !experiment.blind?.baseSha ? { startRef } : {}),
    ...(settlements ? { reviewRoundSettlements: settlements } : {}),
    // Its evidence summary counts the files; only a before/after pair is previewed from the output.
    ...(output && (row.error || output.artifactManifest.length) ? { output } : {}),
    ...(repeatReviewContext
      ? { repeatReviewContext: settledRepeatReview(repeatReviewContext) }
      : {}),
    ...(reviewPublication ? { reviewPublication: settledPublication(reviewPublication) } : {}),
    ...(reviewWorkspace ? { reviewWorkspace: settledWorkspace(reviewWorkspace) } : {}),
    steps: settledSteps(row),
    decisions: settledDecisions(row),
    metrics: settledMetrics(row.metrics),
    ...(row.engineState ? { engineState: settledEngineState(row.engineState) } : {}),
    ...(row.agentContexts
      ? { agentContexts: settledAgentContexts(row, row.agentContexts, explainsFailure) }
      : {}),
  };
}
