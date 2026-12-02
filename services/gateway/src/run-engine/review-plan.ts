import path from 'node:path';

import {
  type AgentContext,
  assertFreshReviewChainSelection,
  effectiveRequiredReviewCount,
  isQualifyingReview,
  isRecord,
  PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES,
  qualifyingPassingReviews,
  reviewEndsWithAcceptedFix,
  type ReviewLineageOption,
  type ReviewPolicy,
  type ReviewRequestContext,
  type ReviewSelection,
  type ReviewSequence,
  type ReviewStatus,
  type Run,
  type RunDecision,
} from '@farmslot/protocol';
import {
  assertWarmReviewContext,
  executionModelFromSelection,
  parseReviewRequestContext,
  parseReviewSelection,
  resolveReviewDispatchDefaults,
  resolveReviewMode,
  reviewContextFromRequest,
  reviewSequenceFromRequest,
  runnerDefersOmittedEffort,
  workerModelFromSelection,
} from '@farmslot/review-dispatch';

import {
  assertLineageBelongsToRun,
  lastValidatedReview,
  latestReviewOfLineage,
  lineageContextForRun,
  reReviewOfStatus,
  resolveWarmReviewerSession,
  reviewerContextMatchesLineage,
  reviewLineageId,
  reviewPRIdentity,
  usableRetainedReviewer,
  warmLineageScope,
  WarmReviewRefusal,
} from '../review/session-mode.js';
import { normalizeRunner } from '../runners/registry.js';

import { isHumanGateReviewRequestAction } from './decision-replay.js';

export const MAX_PUBLISH_GATE_REVIEW_LOOPS = 5;

export function reviewPlanFromSelection(
  selectionData: Record<string, unknown> | undefined,
): ReviewSequence {
  if (!selectionData?.reviewRequest) return [];
  return reviewSequenceFromRequest(selectionData.reviewRequest, {
    maxRows: MAX_PUBLISH_GATE_REVIEW_LOOPS,
  });
}

export function effectiveReviewRunner(selection: ReviewSelection): string {
  return normalizeRunner(selection.runner);
}

export function reviewerContextEffort(
  context: Pick<AgentContext, 'effort'> & { nativeSession?: { effort?: string } },
): string | null {
  return context.effort?.trim() || context.nativeSession?.effort?.trim() || null;
}

export function requestedReviewLoopCount(
  request: Record<string, unknown>,
  fallbackCount = 1,
): number {
  return Object.keys(request).length
    ? reviewSequenceFromRequest(request, { maxRows: MAX_PUBLISH_GATE_REVIEW_LOOPS }).length
    : fallbackCount;
}

/** Pipeline and gate reviews consume the same separate-session review budget. */
export function automaticPublicationReviewPlan(
  policy: ReviewPolicy,
  reviews: ReviewStatus[],
  defaults = resolveReviewDispatchDefaults(undefined, 'review-pr'),
): ReviewSequence {
  const passingSessions = new Set(
    qualifyingPassingReviews(reviews).map((review) => review.reviewerSessionId),
  );
  const missing = Math.max(0, effectiveRequiredReviewCount(policy) - passingSessions.size);
  const selection = parseReviewSelection({ ...defaults, mode: resolveReviewMode() });
  return Array.from({ length: missing }, () => ({ ...selection }));
}

export function remainingExplicitReviewPlan(
  plan: ReviewSequence,
  reviews: ReviewStatus[],
  scope: { requestedAt?: string; source?: ReviewStatus['source'] } = {},
): ReviewSequence {
  const requestedAt = scope.requestedAt ? Date.parse(scope.requestedAt) : Number.NaN;
  const sessions = new Set<string>();
  const passing = reviews.filter((review) => {
    if (
      !isQualifyingReview(review) ||
      review.verdict !== 'pass' ||
      reviewEndsWithAcceptedFix(review) ||
      review.unresolvedCount !== 0 ||
      (scope.source && review.source !== scope.source) ||
      (Number.isFinite(requestedAt) && Date.parse(review.completedAt ?? '') < requestedAt) ||
      sessions.has(review.reviewerSessionId!)
    )
      return false;
    sessions.add(review.reviewerSessionId!);
    return true;
  });
  let completed = 0;
  for (const selection of plan) {
    const execution = executionModelFromSelection(selection);
    const planOmitted = (selection.effort ?? null) === null;
    const omittedDeferredDefault = runnerDefersOmittedEffort(selection.runner) && planOmitted;
    // An omitted row compares through the catalog default. An explicit row does not
    // treat a missing effort as that default.
    const effortMatches = planOmitted
      ? (review: ReviewStatus) => (review.effort ?? execution.effort) === execution.effort
      : (review: ReviewStatus) => review.effort != null && review.effort === execution.effort;
    const index = passing.findIndex(
      (review) =>
        normalizeRunner(review.runner) === normalizeRunner(selection.runner) &&
        (review.model ?? execution.model) === execution.model &&
        (omittedDeferredDefault || effortMatches(review)),
    );
    if (index < 0) break;
    passing.splice(index, 1);
    completed++;
  }
  return plan.slice(completed);
}

/**
 * ADR-063 Amendment 3: the pipeline review ran the dispatch's first row, so its
 * pass of the gate head is that row's result. It never stands for a later row, nor
 * for a WARM row 1, which continues its own lineage at the gate. A plan with a
 * requestedAt was rewritten by a gate, request or recovery: its first row is not row 1.
 */
export function pipelineReviewSatisfiesFirstRow(
  plan: ReviewSequence,
  reviews: ReviewStatus[],
  scope: { headSha?: string; requestedAt?: string },
): boolean {
  return (
    !!scope.headSha &&
    !scope.requestedAt &&
    plan[0]?.mode === 'cold' &&
    remainingExplicitReviewPlan(
      plan.slice(0, 1),
      reviews.filter((review) => review.reviewedHeadSha === scope.headSha),
      { source: 'pipeline' },
    ).length === 0
  );
}

export function humanGateReviewPolicy(
  basePolicy: ReviewPolicy,
  request: Record<string, unknown>,
  options: { actionId?: string; fallbackLoopCount?: number } = {},
): ReviewPolicy {
  return {
    minimumReviews: Math.max(
      basePolicy.minimumReviews,
      requestedReviewLoopCount(request, options.fallbackLoopCount),
    ),
    requestedBy: 'human-gate',
  };
}

export function humanGateReviewRequestFromDecision(
  decision: RunDecision | undefined,
): Record<string, unknown> {
  return (decision?.selectionData?.reviewRequest as Record<string, unknown>) ?? {};
}

export function latestResolvedHumanGateReviewRequestDecision(
  decisions: readonly RunDecision[],
  gateAction?: string,
): RunDecision | undefined {
  return decisions
    .filter(
      (decision) =>
        decision.type === 'engine_human_gate' &&
        !!decision.resolvedAt &&
        isHumanGateReviewRequestAction(decision.resolvedAction) &&
        (!gateAction || decision.resolvedAction === gateAction),
    )
    .sort((a, b) => (b.resolvedAt ?? '').localeCompare(a.resolvedAt ?? ''))[0];
}

export function resolveHumanGateReviewExecutionPlan(input: {
  gateAction: string;
  pendingPlan: readonly ReviewSelection[];
  decisions: readonly RunDecision[];
}): ReviewSequence {
  if (!isHumanGateReviewRequestAction(input.gateAction)) return [...input.pendingPlan];
  const decision = latestResolvedHumanGateReviewRequestDecision(input.decisions, input.gateAction);
  return decision ? reviewPlanFromSelection(decision.selectionData) : [...input.pendingPlan];
}

export interface RecoveryReviewPlan {
  sequence: ReviewSequence;
  context?: ReviewRequestContext;
  note?: string;
  requestedAt?: string;
}

/** Repair historical recovery rows through the operator's original request. */
export function repairUnboundRecoveryReviewPlan(
  run: Run,
  headSha: string | undefined,
): RecoveryReviewPlan | undefined {
  const gate = run.engineState?.publishGate;
  const sequence = gate?.reviewSequence ?? [];
  const context = gate?.reviewSequenceContext;
  if (!sequence.some((row, index) => row.mode === 'warm' && !context?.reviewLineages[index]))
    return undefined;
  const request = latestResolvedHumanGateReviewRequestDecision(run.decisions);
  const original = request ? reviewPlanFromSelection(request.selectionData) : [];
  const originalContext = request?.selectionData?.reviewRequest
    ? reviewContextFromRequest(request.selectionData.reviewRequest)
    : undefined;
  if (original.length && headSha) {
    const remaining = remainingExplicitReviewPlan(
      original,
      (gate?.reviews ?? []).filter((review) => review.reviewedHeadSha === headSha),
      { requestedAt: request?.resolvedAt },
    );
    const remainingContext = originalContext
      ? { reviewLineages: originalContext.reviewLineages.slice(original.length - remaining.length) }
      : undefined;
    if (
      !remaining.some(
        (row, index) => row.mode === 'warm' && !remainingContext?.reviewLineages[index],
      )
    )
      return {
        sequence: remaining,
        context: remainingContext,
        requestedAt: request?.resolvedAt,
        note: 'Recovered remaining reviewers from the original gate request; current-head native reviews are retained.',
      };
  }
  // Older complete replays deleted the request decision. Recover the missing
  // choices from retained reviewer contexts, within the attested extension.
  const grants = (run.reviewBudgetExtensions ?? [])
    .filter((grant) => grant.headSha === headSha)
    .sort((a, b) => a.approvedAt.localeCompare(b.approvedAt));
  if (headSha && grants.length && gate?.reviewPolicy) {
    const passed = qualifyingPassingReviews(
      (gate.reviews ?? []).filter(
        (review) =>
          review.reviewedHeadSha === headSha &&
          Date.parse(review.completedAt ?? '') >= Date.parse(grants[0].approvedAt),
      ),
    );
    const sessions = new Set(passed.map((review) => review.reviewerSessionId));
    const seenChoices = new Set<string>();
    const choices: ReviewSequence = (run.agentContexts ?? [])
      .filter((candidate) => candidate.role === 'review' && candidate.runner)
      .sort(
        (a, b) => Number(sessions.has(b.runnerSessionId)) - Number(sessions.has(a.runnerSessionId)),
      )
      .map<ReviewSelection>((candidate) => ({
        runner: normalizeRunner(candidate.runner),
        model: candidate.model ?? null,
        effort: reviewerContextEffort(candidate),
        mode: 'cold',
      }))
      .filter((choice) => {
        const key = JSON.stringify([choice.runner, choice.model, choice.effort]);
        if (seenChoices.has(key)) return false;
        seenChoices.add(key);
        return true;
      });
    const missing = Math.max(0, effectiveRequiredReviewCount(gate.reviewPolicy) - sessions.size);
    if (choices.length)
      return {
        sequence: remainingExplicitReviewPlan(choices, passed).slice(0, missing),
        requestedAt: grants[0].approvedAt,
        note: 'WARM recovery lost its request lineage. Using COLD for the remaining retained reviewer choices; scoped current-head native PASS is preserved.',
      };
  }
  return {
    sequence: sequence.map((row, index) =>
      row.mode === 'warm' && !context?.reviewLineages[index] ? { ...row, mode: 'cold' } : row,
    ),
    context,
    requestedAt: gate?.reviewSequenceRequestedAt,
    note: 'WARM recovery has no reviewId lineage context. Using COLD review on the same run; prior reviews remain retained.',
  };
}

export function recoveryReviewPlanForActiveFix(run: Run): RecoveryReviewPlan | undefined {
  const contexts = run.agentContexts ?? [];
  if (
    !contexts.some(
      (context) =>
        context.role === 'review-fix' &&
        ['launching', 'working', 'waiting'].includes(context.status),
    )
  )
    return undefined;
  const latest = [...(run.engineState?.publishGate?.reviews ?? [])]
    .reverse()
    .find((review) => review.verdict === 'pass' || review.verdict === 'issues');
  // A retained fix context can outlive its completed review loop. It does not
  // authorize replacing the operator's remaining reviewers after a PASS.
  if (latest?.verdict === 'pass') return undefined;
  const reviewer = contexts
    .filter((context) => context.role === 'review' && context.runner)
    .sort((a, b) =>
      (b.attemptStartedAt ?? b.updatedAt ?? '').localeCompare(
        a.attemptStartedAt ?? a.updatedAt ?? '',
      ),
    )[0];
  if (!reviewer?.runner) return undefined;
  const prior = [...(run.engineState?.publishGate?.reviews ?? [])]
    .reverse()
    .find(
      (review) => reviewer.runnerSessionId && review.reviewerSessionId === reviewer.runnerSessionId,
    );
  const selection: ReviewSelection = {
    runner: normalizeRunner(reviewer.runner),
    model: reviewer.model ?? prior?.model ?? null,
    effort: reviewerContextEffort(reviewer) ?? prior?.effort ?? null,
    mode: 'warm',
  };
  // ADR-063 Amendment 5: the fix's re-review continues its lineage. An unavailable session
  // runs the delta-scoped COLD fallback when the plan executes, never a full-diff COLD.
  if (prior && reReviewOfStatus(prior))
    return {
      sequence: [selection],
      context: {
        reviewLineages: [lineageContextForRun(run, reviewLineageId(prior))],
      },
    };
  return {
    sequence: [{ ...selection, mode: 'cold' }],
    note: 'The active fix has no reviewed lineage to continue. Using a first-pass COLD review on the same run; prior reviews remain retained.',
  };
}

/** Request refusal happens before a parked run is restored or a gate receipt consumed. */
export function assertWarmReviewRequestAvailable(
  run: Run,
  request: unknown,
  runs: readonly Run[],
  options: { requireRetainedSession?: boolean } = {},
): void {
  const sequence = reviewSequenceFromRequest(request);
  const context = reviewContextFromRequest(request);
  const identity = reviewPRIdentity(run);
  assertWarmReviewContext(sequence, context);
  for (const [index, row] of sequence.entries()) {
    if (row.mode !== 'warm') continue;
    const lineage = context?.reviewLineages[index];
    if (!lineage)
      throw new WarmReviewRefusal(
        'missing-session',
        'the requested row has no reviewId lineage context',
      );
    assertLineageBelongsToRun(lineage, run);
    const prior = latestReviewOfLineage(
      run.engineState?.publishGate?.reviews ?? [],
      lineage.reviewId,
    );
    // Session checks still run at launch. A validated re-review can use their delta fallback.
    if (
      !options.requireRetainedSession &&
      prior?.runner &&
      normalizeRunner(prior.runner) === normalizeRunner(row.runner) &&
      reReviewOfStatus(prior)
    )
      continue;
    const nativeOwners = new Set(
      runs
        .filter(
          (candidate) =>
            candidate.project === run.project &&
            warmLineageScope(candidate) === warmLineageScope(run),
        )
        .flatMap(
          (candidate) =>
            candidate.agentContexts?.flatMap((context) =>
              context.role === 'review' &&
              reviewerContextMatchesLineage(
                context,
                lineage.reviewId,
                latestReviewOfLineage(
                  candidate.engineState?.publishGate?.reviews ?? [],
                  lineage.reviewId,
                )?.id,
              ) &&
              context.nativeSession
                ? [context.nativeSession.ownerPrincipalId]
                : [],
            ) ?? [],
        ),
    );
    if (nativeOwners.size > 1)
      throw new WarmReviewRefusal(
        'session-unavailable',
        'the reviewer lineage has ambiguous native ownership',
      );
    const nativeOwner = [...nativeOwners][0];
    const transport = nativeOwner ? 'native' : (run.transport ?? 'tmux');
    const execution = executionModelFromSelection(row);
    const ownerPrincipalId =
      nativeOwner ?? run.nativeOwnerPrincipalId ?? run.createdByPrincipalId ?? null;
    // A busy reviewer is not unavailable: the launch waits for its turn (ADR-063 Amendment 5).
    const retained = resolveWarmReviewerSession(
      {
        runId: run.id,
        reviewId: lineage.reviewId,
        familyId: warmLineageScope(run),
        project: run.project,
        ownerPrincipalId,
        ...(transport === 'tmux'
          ? { ownerPrincipalGeneration: run.createdByPrincipalGeneration }
          : {}),
        transport,
        taskDir: run.taskFile ? path.dirname(run.taskFile) : '',
        artifactScope: lineage.reviewId,
        runner: execution.runner,
        model: execution.model,
        // The recorded row effort. An omitted Claude effort stays unset; Codex still fills high.
        effort: workerModelFromSelection(row).effort,
        ...identity,
      },
      runs,
      { allowBusy: true },
    );
    if (!retained)
      throw new WarmReviewRefusal(
        'missing-session',
        'the reviewId has no verified retained session and reviewed head',
      );
    // The gate and the request refuse what launch would: the same reviewer checks.
    usableRetainedReviewer(
      retained,
      { ownerPrincipalId, slotId: run.slotId, allowBusy: true },
      runs,
    );
  }
}

/**
 * The lineages a gate Request Review can continue, with their session's availability on this
 * run (ADR-063 Amendment 5). The picker keeps validated lineages WARM, with a delta fallback.
 */
export async function reviewLineageOptionsForRun(
  run: Run,
  runs: readonly Run[],
  headSha: string | undefined,
  descends: (ancestor: string, head: string) => Promise<boolean>,
): Promise<ReviewLineageOption[]> {
  const latest = new Map<string, ReviewStatus>();
  for (const review of run.engineState?.publishGate?.reviews ?? [])
    latest.set(reviewLineageId(review), review);
  const options: ReviewLineageOption[] = [];
  for (const [reviewId, review] of latest) {
    // A refused request keeps its lineage: the earlier validated result names it.
    const validated = lastValidatedReview(review);
    if (!review.runner || !validated) continue;
    const reviewedHeadSha = validated.headSha;
    const context = lineageContextForRun(run, reviewId);
    const selection = {
      runner: normalizeRunner(review.runner),
      model: review.model ?? null,
      effort: review.effort ?? null,
    };
    let unavailableReason: string | undefined;
    try {
      assertWarmReviewRequestAvailable(
        run,
        { ...selection, mode: 'warm', context: { reviewLineages: [context] } },
        runs,
        { requireRetainedSession: true },
      );
      if (headSha && reviewedHeadSha !== headSha && !(await descends(reviewedHeadSha, headSha)))
        unavailableReason = 'the current head no longer descends from the last reviewed head';
    } catch (error) {
      // Any reason this lineage can't be continued is shown to the person, never hidden.
      if (!(error instanceof Error)) throw error;
      unavailableReason = error instanceof WarmReviewRefusal ? error.detail : error.message;
    }
    options.push({
      context,
      ...selection,
      reviewedAt: review.completedAt ?? review.startedAt ?? '',
      ...(unavailableReason ? { unavailableReason } : {}),
    });
  }
  return options;
}

export function assertPrimaryReviewContext(
  input: Pick<Run, 'flowType' | 'ticketOrPr' | 'reviewMode' | 'reviewContext' | 'prWork'>,
): void {
  const mode = resolveReviewMode({ run: input });
  const raw = input.reviewContext ?? input.prWork?.review?.options.reviewContext;
  const context = raw ? parseReviewRequestContext(raw) : undefined;
  if (context?.freshChain) {
    assertFreshReviewChainSelection({ ...context, mode });
    if (input.flowType !== 'review-pr')
      throw new Error('A fresh review chain applies only to a new review-pr request');
  }
  if (mode !== 'warm') return;
  if (!context)
    throw new WarmReviewRefusal(
      'missing-session',
      'WARM requires explicit reviewId lineage context',
    );
  const bindings = context.reviewLineages.filter(
    (binding): binding is NonNullable<typeof binding> => !!binding,
  );
  if (!bindings.length || new Set(bindings.map((binding) => binding.reviewId)).size !== 1)
    throw new WarmReviewRefusal(
      'missing-session',
      'the requested primary review lineage is missing or ambiguous',
    );
  if (input.flowType !== 'review-pr') return;
  const pr = reviewPRIdentity({ ticketOrPr: input.ticketOrPr, prWork: input.prWork });
  if (
    !pr ||
    bindings.some(
      (binding) =>
        !binding.repository ||
        binding.repository.toLowerCase() !== pr.repository.toLowerCase() ||
        binding.prNumber !== pr.prNumber,
    )
  )
    throw new WarmReviewRefusal(
      'pr-mismatch',
      'the requested review lineage belongs to a different repository/PR',
    );
}

/** The recorded admission refusal, not an invented reviewer verdict. */
export function reviewBudgetStopReason(run: Pick<Run, 'steps'>): string | undefined {
  const rejection = run.steps.find((step) => step.name === 'review')?.outputs
    ?.reviewLaunchRejection;
  return isRecord(rejection) &&
    rejection.code === PUBLICATION_REVIEW_LAUNCH_REJECTION_CODES.roundLimitReached &&
    typeof rejection.message === 'string'
    ? rejection.message
    : undefined;
}
