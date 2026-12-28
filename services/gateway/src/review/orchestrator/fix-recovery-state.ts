import {
  type AgentContext,
  type ReviewAttempt,
  type ReviewDiffSnapshot,
  type ReviewIssue,
  type ReviewMode,
  type ReviewValidationDepth,
  type Run,
  type WorkerSignal,
} from '@farmslot/protocol';

import { upsertAgentContext } from '../../agents/contexts.js';
import { getRun } from '../../runs/store.js';
import { type ReviewAgentResult } from '../review-agent.js';
import { reviewLineageId } from '../session-mode.js';
import { debugReviewLog, readPersistedReviewSnapshot } from '../snapshots.js';

import { readReviewFixIssues } from './fix-signals.js';
import { resolveRecoveredFixBaseSha } from './policy.js';
import { type AdoptedFixTurn, type SlotVars } from './types.js';

export interface RecoveredFixState {
  issues: ReviewIssue[];
  fixBaseSha: string | null;
  ownerReview: NonNullable<NonNullable<Run['engineState']>['publishGate']>['reviews'] extends
    | Array<infer R>
    | undefined
    ? R | undefined
    : undefined;
  lineage: string | undefined;
  reviewedLoop: number;
  /** Launch times of the review context that raised the findings (its receipt identity). */
  reviewedLaunchTimes: string[];
  recheckLoop: number;
  reviewSnapshot: ReviewDiffSnapshot | undefined;
  priorResult: ReviewAgentResult;
  /** An adopted turn's full history. Others rebuild the reviewed attempt from the slot. */
  recordedAttempts?: ReviewAttempt[];
}

/**
 * Older contexts can be migrated only after their opaque worker attempt matches. Bind the review
 * generation then; never infer it from clocks.
 */
async function bindLegacyFixScope(
  runId: string,
  fixContext: AgentContext,
  artifactScope: string,
): Promise<boolean> {
  const rebound = await upsertAgentContext(
    runId,
    'review-fix',
    { id: fixContext.id },
    {
      resolvePatch: (current) =>
        current &&
        current.attemptStartedAt === fixContext.attemptStartedAt &&
        current.signalAttemptId === fixContext.signalAttemptId &&
        !current.artifactScope
          ? { id: fixContext.id, artifactScope }
          : null,
    },
  );
  return Boolean(rebound);
}

export async function loadRecoveredFixState(opts: {
  vars: SlotVars;
  taskDir: string;
  runId: string;
  run: Run | undefined;
  fixContext: AgentContext;
  fixSignal: WorkerSignal | undefined;
  findingsArtifactScope: string | null | undefined;
  mode: ReviewMode;
  reviewId: string | null | undefined;
  validationDepth: ReviewValidationDepth;
  adoptFixTurn?: AdoptedFixTurn;
}): Promise<RecoveredFixState | null> {
  const {
    vars,
    taskDir,
    runId,
    run,
    fixContext,
    fixSignal,
    findingsArtifactScope,
    mode,
    reviewId,
    validationDepth,
  } = opts;
  if (
    findingsArtifactScope &&
    !fixContext.artifactScope &&
    !(fixSignal && (await bindLegacyFixScope(runId, fixContext, findingsArtifactScope)))
  )
    return null;

  // An adopted turn's findings are the recorded ones: its worker can edit the slot's copy.
  const recordedAttempts = opts.adoptFixTurn?.attempts;
  const raised = recordedAttempts?.at(-1);
  const issues = raised ? (raised.issues ?? []) : await readReviewFixIssues(vars, taskDir);
  if (issues === null) return null;
  if (issues.length === 0) {
    await upsertAgentContext(
      runId,
      'review-fix',
      { id: fixContext.id },
      {
        resolvePatch: (current) =>
          current &&
          current.artifactScope === findingsArtifactScope &&
          current.attemptStartedAt === fixContext.attemptStartedAt &&
          current.signalAttemptId === fixContext.signalAttemptId
            ? { id: fixContext.id, status: 'failed' }
            : null,
      },
    );
    debugReviewLog(
      `[review] run ${runId.slice(0, 8)} — fix context has no materialized findings; rebuilding from the review result`,
    );
    return null;
  }

  const latestRun = getRun(runId) ?? run;
  const fixBaseSha = resolveRecoveredFixBaseSha(latestRun, fixContext, findingsArtifactScope);
  const ownerReview = latestRun?.engineState?.publishGate?.reviews?.find(
    (review) => review.id === (fixContext.artifactScope ?? findingsArtifactScope),
  );
  const lineage = (ownerReview && reviewLineageId(ownerReview)) ?? reviewId ?? undefined;
  // The fix follows the review that raised its findings: re-review at the next loop.
  const reviewedContext = [...(latestRun?.agentContexts ?? [])]
    .reverse()
    .find(
      (context) =>
        context.role === 'review' &&
        !!lineage &&
        context.reviewId === lineage &&
        typeof context.reviewLoopNumber === 'number',
    );
  const reviewedLoop =
    raised?.loopNumber ??
    reviewedContext?.reviewLoopNumber ??
    ownerReview?.attempts?.at(-1)?.loopNumber ??
    1;
  const reviewedLaunchTimes = [
    reviewedContext?.startedAt,
    reviewedContext?.attemptStartedAt,
  ].filter((time): time is string => !!time);
  const recheckLoop = reviewedLoop + 1;
  // A pipeline review has no gate row: what it reviewed is in the snapshot it persisted.
  const reviewSnapshot =
    raised?.reviewSnapshot ??
    ownerReview?.reviewSnapshot ??
    (await readPersistedReviewSnapshot(vars, taskDir, reviewedLoop, findingsArtifactScope))
      ?.snapshot;
  const priorResult: ReviewAgentResult = {
    reviewId: lineage,
    mode: ownerReview?.mode ?? mode,
    session: raised?.session ?? ownerReview?.session,
    reviewerSessionId: ownerReview?.reviewerSessionId,
    verdict: 'issues',
    issues,
    validationDepth,
    usage: raised?.usage ?? ownerReview?.usage,
    reviewSnapshot,
  };
  return {
    issues,
    fixBaseSha,
    ownerReview,
    lineage,
    reviewedLoop,
    reviewedLaunchTimes,
    recheckLoop,
    reviewSnapshot,
    priorResult,
    ...(recordedAttempts ? { recordedAttempts: [...recordedAttempts] } : {}),
  };
}
