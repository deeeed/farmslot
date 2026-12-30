import {
  PipelineSteps as PS,
  type ReviewSelection,
  type Run,
  type RunReplayStepParams,
  staticReviewReplayBlock,
} from '@farmslot/protocol';
import { parseReviewSelection } from '@farmslot/review-dispatch';

import { supersededMultiPrRunReplayRefusal } from '../../../backlog/store.js';
import { GatewayMethodError } from '../../../core/method-error.js';
import {
  canRecoverReviewFixPass,
  pipelineReviewSelection,
  resolveReviewRunnerModel,
  reviewSessionForReplay,
} from '../../../review/orchestrator.js';
import { lastReviewedBaseline } from '../../../review/replay-continuation.js';
import { WarmReviewRefusal } from '../../../review/session-mode.js';
import { getReviewConfig } from '../../../review/templates.js';
import {
  assertUncertainReviewerKnown,
  uncertainReviewerToAdopt,
} from '../../../review/uncertain-reviewer.js';
import { assertRunNotArchiving } from '../../../run-lifecycle/archive-fence.js';
import { cancelledSlotReplayRefusal } from '../../../run-lifecycle/cancelled-slot-reclaim.js';
import {
  assertNativeRunner,
  assertSupportedRunnerSpelling,
  normalizeRunner,
  runnerDefaultModel,
} from '../../../runners/registry.js';
import { getRun } from '../../../runs/store.js';
import { assertNativeRunOwner } from '../../../security/native-worker-owner.js';
import { assertWorkerReplayCompatibility } from '../runner-compat-validation.js';

import {
  assertReplayOutsideTerminalCleanup,
  type ReplayReviewFallback,
  type ResolvedReplayInput,
} from './types.js';

function assertReplayRunEligible(existing: Run, params: RunReplayStepParams): void {
  if (existing.output?.closedAt)
    throw new Error(
      'Execution was closed after output review; start a fresh run for further validation',
    );
  if (existing.engineState?.operatorForceCompleted) {
    throw new Error(`Run ${params.runId} was force-completed and cannot be replayed`);
  }
  assertRunNotArchiving(params.runId);
  assertReplayOutsideTerminalCleanup(existing);
  if (existing.readOnly) {
    throw new Error(
      `Run ${params.runId.slice(0, 8)} is a read-only imported reference and cannot be replayed`,
    );
  }
  if (params.freshDispatch) {
    if (params.stepName !== PS.DISPATCH) {
      throw new Error('freshDispatch is valid only when replaying dispatch');
    }
    if (existing.transport !== 'native' && !existing.engineState?.flags?.warmSessionReuse) {
      throw new Error('freshDispatch requires a retained-session handoff run');
    }
  }
}

interface ReplayReviewSession {
  replaySession?: ReturnType<typeof reviewSessionForReplay>;
  fallback?: ReplayReviewFallback;
  rereviewOfContextId?: string;
}

/**
 * The prior round's session or, when it cannot be continued, a fresh one: an interrupted handoff
 * releases the prior reviewer's session, and no later replay gets it back. The fresh session
 * reviews what changed since that round; only a run without a reviewed head starts over COLD.
 */
function replayReviewSession(
  existing: Run,
  prior: ReviewSelection | undefined,
): ReplayReviewSession {
  const baseline = lastReviewedBaseline(existing, prior);
  // Kept beside a valid session too: that can still turn out to be gone when the reviewer starts.
  const rereviewOfContextId = baseline?.contextId;
  try {
    return { replaySession: reviewSessionForReplay(existing, prior), rereviewOfContextId };
  } catch (error) {
    if (!(error instanceof WarmReviewRefusal) || error.reason !== 'session-unavailable')
      throw error;
    const reviewer = baseline ?? prior;
    console.warn(
      `[run] replay of ${existing.id.slice(0, 8)} reviews in a fresh session: ${error.detail}`,
    );
    return {
      rereviewOfContextId,
      fallback: {
        reason: error.detail,
        selection:
          reviewer &&
          parseReviewSelection({
            runner: reviewer.runner,
            model: reviewer.model,
            effort: reviewer.effort,
            mode: baseline ? 'warm' : 'cold',
          }),
      },
    };
  }
}

export async function resolveReplayInputAndOverrides(
  params: RunReplayStepParams,
): Promise<{ existing: Run; input: ResolvedReplayInput }> {
  if (params.freshDispatch !== undefined && typeof params.freshDispatch !== 'boolean')
    throw new Error('freshDispatch must be a boolean');
  if (
    params.triggeredBy !== undefined &&
    params.triggeredBy !== 'auto-recovery' &&
    params.triggeredBy !== 'operator'
  ) {
    throw new Error(`Invalid runReplayStep triggeredBy: ${String(params.triggeredBy)}`);
  }
  const existing = getRun(params.runId);
  if (existing) {
    const reclaimed = cancelledSlotReplayRefusal(existing);
    if (reclaimed) throw new Error(reclaimed);
  }
  if (!existing) throw new Error(`Run not found: ${params.runId}`);
  const superseded = supersededMultiPrRunReplayRefusal(existing);
  if (superseded) throw new Error(superseded);
  if (existing.reviewWorkspaceTarget) assertNativeRunOwner(existing);
  const reviewBlock = staticReviewReplayBlock(existing, params);
  if (reviewBlock)
    throw new GatewayMethodError('REVIEW_RESTART_REQUIRED', reviewBlock, {
      userAction:
        'Open the PR and choose Request review / QA to select a runner for a new review round. Cancel a still-active old attempt first.',
      details: { runId: existing.id, ticketOrPr: existing.ticketOrPr, action: 'request-review' },
    });
  const initialNativeStatus = existing.transport === 'native' ? existing.status : undefined;
  const hasRunnerOverride = params.runner !== undefined || params.model !== undefined;
  const hasReviewerOverride = hasRunnerOverride && params.stepName === PS.REVIEW;
  const hasWorkerRunnerOverride = hasRunnerOverride && !hasReviewerOverride;
  if (existing.transport === 'native' && hasWorkerRunnerOverride && params.stepName !== PS.DISPATCH)
    throw new Error('Change a native worker runner/model through dispatch replay');
  if (existing.transport === 'native' && hasWorkerRunnerOverride && params.runner !== undefined)
    assertNativeRunner(normalizeRunner(params.runner));
  if (
    hasRunnerOverride &&
    params.stepName !== PS.DISPATCH &&
    params.stepName !== PS.MONITOR &&
    params.stepName !== PS.REVIEW
  ) {
    throw new Error(
      'runner/model override is valid only when replaying dispatch, monitor, or review',
    );
  }
  assertSupportedRunnerSpelling(params.runner);
  const priorReviewSelection =
    params.stepName === PS.REVIEW ? pipelineReviewSelection(existing) : undefined;
  const reviewOverride = hasReviewerOverride
    ? resolveReviewRunnerModel(await getReviewConfig(existing.project), {
        reviewRunner: params.runner ?? priorReviewSelection?.runner,
        model:
          params.model ?? (params.runner ? undefined : (priorReviewSelection?.model ?? undefined)),
      })
    : undefined;
  const replayRunner = params.runner
    ? normalizeRunner(params.runner)
    : normalizeRunner(existing.metrics.runner);
  const replayModel =
    params.model ?? (params.runner ? runnerDefaultModel(replayRunner) : existing.metrics.model);
  const { clearIncompatibleEffort: clearReplayEffort } = assertWorkerReplayCompatibility(
    hasWorkerRunnerOverride,
    replayRunner,
    replayModel,
    existing.effort,
  );
  const continuesReview = params.stepName === PS.REVIEW && !hasReviewerOverride;
  const triggeredBy = params.triggeredBy ?? 'operator';
  // An operator replays a review that is under way to replace its reviewer.
  const replacesReviewer = triggeredBy === 'operator' && existing.status === 'reviewing';
  const adopts = continuesReview && !replacesReviewer;
  if (adopts) assertUncertainReviewerKnown(existing);
  const adoptedReviewer = adopts ? uncertainReviewerToAdopt(existing) : undefined;
  const {
    replaySession,
    fallback: reviewFallback,
    rereviewOfContextId,
  } = continuesReview && !adoptedReviewer
    ? replayReviewSession(existing, priorReviewSelection)
    : ({} as ReplayReviewSession);
  const recoveredFix = replaySession
    ? existing.agentContexts?.find((context) =>
        canRecoverReviewFixPass(context, replaySession.taskDir, replaySession.artifactScope, true),
      )
    : undefined;
  const replayReviewSelection = reviewOverride
    ? parseReviewSelection({
        runner: reviewOverride.reviewRunner,
        model: reviewOverride.model,
        effort: null,
        mode: 'cold',
      })
    : replaySession
      ? parseReviewSelection({
          runner: replaySession.runner,
          model: replaySession.model,
          effort: replaySession.effort,
          mode: 'warm',
        })
      : adoptedReviewer
        ? parseReviewSelection({
            runner: adoptedReviewer.runner,
            model: adoptedReviewer.model ?? null,
            effort: adoptedReviewer.effort ?? null,
            mode: adoptedReviewer.nativeSession?.handoffFrom ? 'warm' : 'cold',
          })
        : (reviewFallback?.selection ?? priorReviewSelection);
  const startedFromDone = existing.status === 'done';
  assertReplayRunEligible(existing, params);
  // Replaying a cancelled run is supported (e.g. resuming ci-watch on an
  // update-branch run). Cancelling released the node, so the graph may have
  // re-queued its work. Claim-aware reclaim revokes any exclusive queue
  // claim before the run goes live, so a dispatcher that loses the claim stops
  // before createRun rather than racing a revived run. No entry-time refuse on
  // `dispatching` — claims replaced that weaker status-flag guard.
  return {
    existing,
    input: {
      initialNativeStatus,
      hasWorkerRunnerOverride,
      replayRunner,
      replayModel,
      clearReplayEffort,
      replaySession,
      recoveredFix,
      adoptedReviewer,
      reviewFallback,
      rereviewOfContextId,
      replayReviewSelection,
      startedFromDone,
      triggeredBy,
    },
  };
}
