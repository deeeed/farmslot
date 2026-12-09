import {
  isTerminalRunStatus,
  type RepeatReviewContext,
  type Run,
  type RunReviewResult,
} from '@farmslot/protocol';
import {
  defaultEffortForRunner,
  resolveReviewMode,
  retainedEffortMatches,
  runnerDefersOmittedEffort,
} from '@farmslot/review-dispatch';

import { reviewPRIdentity } from '../review/pr-identity.js';
import { incrementalReviewAvailable } from '../run-engine/engine-decisions.js';
import { runnerSupportsSessionContinuation } from '../runners/registry.js';
import { runPrincipalOwner, samePrincipalOwner } from '../security/work-originator.js';

import {
  nativeReviewerMismatches,
  retainedWorkspaceNativeSession,
  successorNativeSessionCompatible,
  usesRetainedWorkspaceCwd,
} from './native-continuity.js';
import { reviewWorkspaceExpiry, sameReviewPR } from './retention-policy.js';

export { retainedWorkspaceNativeSession, usesRetainedWorkspaceCwd };

type WorkspaceReviewerRun = Pick<
  Run,
  | 'id'
  | 'project'
  | 'ticketOrPr'
  | 'effort'
  | 'reviewMode'
  | 'prWork'
  | 'transport'
  | 'nativeProfile'
  | 'nativeOwnerPrincipalId'
  | 'createdByPrincipalId'
  | 'createdByPrincipalGeneration'
  | 'reviewWorkspaceTarget'
  | 'reviewContext'
> & { metrics: Pick<Run['metrics'], 'runner' | 'model'> };

function isManagedWorkspaceTransport(transport: Run['transport']): transport is 'tmux' | 'native' {
  return transport === 'tmux' || transport === 'native';
}

/** Each identity or stopped-reviewer check the retained reviewer fails, by name. */
function workspaceReviewerMismatches(run: WorkspaceReviewerRun, prior: Run): string[] {
  const reviewer = prior.agentContexts?.find((candidate) => candidate.id === 'review');
  const owner = runPrincipalOwner(run);
  const priorOwner = runPrincipalOwner(prior);
  // Native session ownership is id-only; the creator must be the same identity generation.
  const sameOwner =
    Boolean(run.nativeOwnerPrincipalId) &&
    run.nativeOwnerPrincipalId === prior.nativeOwnerPrincipalId &&
    Boolean(owner && priorOwner && samePrincipalOwner(owner, priorOwner));
  const mismatches: string[] = [];
  const sameTransport =
    isManagedWorkspaceTransport(run.transport) && prior.transport === run.transport;
  if (!sameTransport) mismatches.push('transport');
  if (prior.reviewWorkspace?.retainedAt && !prior.reviewWorkspace.executionStoppedAt)
    mismatches.push('execution not stopped');
  if (sameTransport && run.transport === 'native') {
    for (const issue of nativeReviewerMismatches(run, prior, reviewer)) {
      if (!mismatches.includes(issue)) mismatches.push(issue);
    }
  }
  if (!sameOwner) mismatches.push('owner');
  if (run.project !== prior.project) mismatches.push('project');
  if (prior.reviewWorkspace?.machine !== run.reviewWorkspaceTarget?.machine)
    mismatches.push('machine');
  if (reviewer?.role !== 'review' || reviewer.status !== 'complete') {
    mismatches.push('no completed reviewer');
    return mismatches;
  }
  if (!retainedEffortMatches(reviewer.runner, reviewer.effort, run.effort))
    mismatches.push('effort');
  if (reviewer.runner !== run.metrics.runner) mismatches.push('runner');
  if (reviewer.model !== run.metrics.model) mismatches.push('model');
  return mismatches;
}

/** Shared identity and stopped-reviewer metadata, independent of the lifecycle admission rule. */
function matchingWorkspaceReviewer(run: WorkspaceReviewerRun, prior: Run) {
  return workspaceReviewerMismatches(run, prior).length
    ? undefined
    : prior.agentContexts?.find((candidate) => candidate.id === 'review');
}

/** Why the retained reviewer cannot continue: the failed checks, requested vs retained. */
function workspaceReviewerRefusalDetail(
  run: WorkspaceReviewerRun,
  prior: Run,
  requestedReviewId: string | undefined,
): string {
  const reviewer = prior.agentContexts?.find((candidate) => candidate.id === 'review');
  const mismatches = [
    ...(isTerminalRunStatus(prior.status) ? [] : ['prior not terminal']),
    ...workspaceReviewerMismatches(run, prior),
  ];
  if (!mismatches.length)
    return `mismatch: reviewId; requested ${requestedReviewId ?? 'none'}, retained ${reviewer?.reviewId ?? 'none'}`;
  const describe = (runner?: string | null, model?: string | null, effort?: string | null) =>
    `${runner ?? 'no runner'} ${model ?? 'no model'} effort ${effort ?? 'default'}`;
  return `mismatch: ${mismatches.join(', ')}; requested ${describe(run.metrics.runner, run.metrics.model, run.effort)}, retained ${describe(reviewer?.runner, reviewer?.model, reviewer?.effort)}`;
}

/** A continuation pairs only after its predecessor has actually reached a terminal state. */
export function compatibleWorkspaceReviewer(run: WorkspaceReviewerRun, prior: Run) {
  return isTerminalRunStatus(prior.status) ? matchingWorkspaceReviewer(run, prior) : undefined;
}

/** Posting can block after execution stops; re-review admission precedes superseding that block. */
export function rereviewWorkspaceReviewer(run: Run) {
  if (!['done', 'failed', 'blocked'].includes(run.status)) return undefined;
  if (run.status === 'blocked' && !run.reviewWorkspace?.executionStoppedAt) return undefined;
  const reviewer = matchingWorkspaceReviewer(run, run);
  if (
    reviewer &&
    run.transport === 'native' &&
    !run.reviewWorkspace?.transferredTo &&
    !retainedWorkspaceNativeSession(run, run, run)
  )
    return undefined;
  return reviewer;
}

/** Select the effort before either managed workspace transport starts its reviewer. */
export function workspaceReviewDispatchEffort(run: Run): string | undefined {
  if (
    run.effort != null ||
    !runnerDefersOmittedEffort(run.metrics.runner) ||
    run.agentContexts?.some((context) => context.id === 'review')
  ) {
    return run.effort;
  }
  const session = run.repeatReviewContext?.session;
  if (resolveReviewMode({ run }) === 'warm' || session?.fallback) {
    return session?.effort ?? undefined;
  }
  if (run.metrics.runner === 'claude') {
    return defaultEffortForRunner('claude', run.metrics.model) ?? undefined;
  }
  return undefined;
}

function successorWorkspaceMatches(
  run: WorkspaceReviewerRun,
  source: Run,
  successor: Run,
): boolean {
  const workspace = successor.reviewWorkspace;
  return (
    Boolean(workspace?.executionStoppedAt) &&
    workspace?.continuedFrom?.runId === source.id &&
    workspace?.workspaceId === source.reviewWorkspace?.workspaceId &&
    workspace?.checkoutPath === source.reviewWorkspace?.checkoutPath &&
    workspace?.machine === run.reviewWorkspaceTarget?.machine &&
    successor.transport === run.transport &&
    successor.project === run.project &&
    successor.nativeOwnerPrincipalId === run.nativeOwnerPrincipalId &&
    sameReviewPR(successor, run)
  );
}

function isCompatibleTransferSuccessor(
  run: WorkspaceReviewerRun,
  source: Run,
  successor: Run | undefined,
  reviewer: NonNullable<Run['agentContexts']>[number],
): successor is Run {
  if (!successor || !isTerminalRunStatus(successor.status) || successor.reviewResult) return false;
  const successorOwner = runPrincipalOwner(successor);
  const owner = runPrincipalOwner(run);
  const successorEffort =
    successor.effort ??
    (runnerDefersOmittedEffort(run.metrics.runner)
      ? successor.repeatReviewContext?.session?.effort
      : null);
  return (
    successorWorkspaceMatches(run, source, successor) &&
    successorNativeSessionCompatible(run, successor, reviewer.nativeSession?.sessionId) &&
    !successor.decisions?.some((decision) => !decision.resolvedAt) &&
    !successor.agentContexts?.some(
      (context) => !['complete', 'failed', 'idle'].includes(context.status),
    ) &&
    !Object.values(successor.reviewRoundSettlements ?? {}).some(
      (settlement) => settlement.kind === 'pending' || settlement.kind === 'verdict',
    ) &&
    Boolean(owner && successorOwner && samePrincipalOwner(owner, successorOwner)) &&
    successor.metrics.runner === run.metrics.runner &&
    successor.metrics.model === run.metrics.model &&
    retainedEffortMatches(run.metrics.runner, successorEffort, run.effort) &&
    successor.repeatReviewContext?.session?.reviewId === reviewer.reviewId &&
    successor.repeatReviewContext?.session?.priorSessionId === reviewer.runnerSessionId
  );
}

/** Follow only stopped, no-verdict transfers; the validated baseline remains unchanged. */
export function resolveWorkspaceContinuationSource(
  run: WorkspaceReviewerRun,
  baseline: Run,
  read: (id: string) => Run | undefined,
  reviewId: string,
): Run {
  const reviewer = compatibleWorkspaceReviewer(run, baseline);
  if (!reviewer || reviewer.reviewId !== reviewId)
    throw new Error('WARM review unavailable: incompatible retained reviewer source');
  let source = baseline;
  while (
    source.reviewWorkspace?.transferredTo &&
    source.reviewWorkspace.transferredTo.runId !== run.id
  ) {
    const successor = read(source.reviewWorkspace.transferredTo.runId);
    if (!isCompatibleTransferSuccessor(run, source, successor, reviewer))
      throw new Error('WARM review unavailable: retained workspace is held by its successor');
    source = successor;
  }
  return source;
}

function workspaceWarmFallbackReason(
  run: WorkspaceReviewerRun,
  source: Run,
): { reason: 'session-resume-unsupported' | 'session-unavailable'; detail: string } | undefined {
  if (source.reviewWorkspace?.cleanedAt) {
    return {
      reason: 'session-unavailable',
      detail: 'The retained source was reclaimed; reviewing the retained delta in a fresh session.',
    };
  }
  const transport = run.transport === 'native' ? 'native' : 'tmux';
  if (!runnerSupportsSessionContinuation(run.metrics.runner, transport)) {
    return {
      reason: 'session-resume-unsupported',
      detail: `The runner cannot continue a saved ${transport === 'native' ? 'native' : 'terminal'} session; reviewing the retained delta in a fresh session.`,
    };
  }
  return undefined;
}

/** Retained identity is required before a WARM workspace review can launch. */
export function configureWorkspaceContinuity(
  run: WorkspaceReviewerRun,
  prior: Run,
  context: RepeatReviewContext,
  subject?: import('@farmslot/protocol').ReviewWorkspaceSubject,
  history: readonly Run[] = [],
): void {
  const mode = resolveReviewMode({ run });
  context.mode = mode;
  const expiresAt = reviewWorkspaceExpiry(prior);
  const expired = expiresAt && Date.now() >= Date.parse(expiresAt);
  const requestedLineage = run.reviewContext?.reviewLineages[0]?.reviewId;
  const retainedLineage = context.session?.reviewId ?? requestedLineage;
  if (expired && retainedLineage && (mode === 'warm' || requestedLineage)) {
    const reviewer =
      mode === 'cold'
        ? prior.agentContexts?.find((context) => context.id === 'review')
        : compatibleWorkspaceReviewer(run, prior);
    if (!reviewer || reviewer.reviewId !== retainedLineage)
      throw new Error('WARM review unavailable: foreign or incompatible retained reviewer');
    context.mode = 'cold';
    context.session = {
      mode: 'cold',
      continuity: 'fresh',
      reviewId: reviewer.reviewId,
      priorRunId: prior.id,
      priorSessionId: reviewer.runnerSessionId ?? undefined,
      repository: context.repository,
      prNumber: context.prNumber,
      lastReviewedHeadSha: context.priorReviewedHeadSha,
      // An explicit cold launch uses its own effort. A warm expiry keeps the compatible reviewer.
      effort: mode === 'cold' ? (run.effort ?? null) : (reviewer.effort ?? null),
      fallback: {
        reason: 'retention-expired',
        detail: `Retained reviewer expired at ${expiresAt}; starting a cold review.`,
        comparedRanges: subject ? [`${subject.baseSha}...${subject.headSha}`] : [],
      },
    };
    return;
  }
  if (mode === 'cold') {
    context.session = { mode, continuity: 'fresh', priorRunId: prior.id };
    return;
  }
  if (!incrementalReviewAvailable(context))
    throw new Error(
      `WARM review unavailable: ${context.warmUnavailableReason ?? 'missing prior reviewed head'}`,
    );
  const priorPr = reviewPRIdentity({ ticketOrPr: prior.ticketOrPr, prWork: prior.prWork });
  const requestedPr = reviewPRIdentity({ ticketOrPr: run.ticketOrPr, prWork: run.prWork });
  if (
    !priorPr ||
    !requestedPr ||
    priorPr.repository.toLowerCase() !== context.repository.toLowerCase() ||
    requestedPr.repository.toLowerCase() !== context.repository.toLowerCase() ||
    priorPr.prNumber !== context.prNumber ||
    requestedPr.prNumber !== context.prNumber
  )
    throw new Error('WARM review unavailable: repository/PR mismatch');
  const reviewer = compatibleWorkspaceReviewer(run, prior);
  if (!context.session?.reviewId || reviewer?.reviewId !== context.session.reviewId)
    throw new Error(
      `WARM review unavailable: missing or foreign reviewId lineage (${workspaceReviewerRefusalDetail(run, prior, context.session?.reviewId)})`,
    );
  const source = resolveWorkspaceContinuationSource(
    run,
    prior,
    (id) => history.find((candidate) => candidate.id === id),
    context.session.reviewId,
  );
  const fallback = workspaceWarmFallbackReason(run, source);
  if (fallback) {
    const currentHead = context.currentHeadSha ?? subject?.headSha;
    if (!currentHead) throw new Error('WARM review unavailable: missing current reviewed head');
    context.mode = 'cold';
    context.session = {
      mode: 'cold',
      continuity: 'fresh',
      reviewId: reviewer.reviewId,
      priorRunId: source.id,
      priorSessionId: reviewer.runnerSessionId ?? undefined,
      repository: context.repository,
      prNumber: context.prNumber,
      lastReviewedHeadSha: context.priorReviewedHeadSha,
      effort: reviewer.effort ?? null,
      fallback: {
        ...fallback,
        comparedRanges: [`${context.priorReviewedHeadSha}..${currentHead}`],
      },
    };
    return;
  }
  if (
    !reviewer?.runnerSessionId ||
    (run.transport === 'native' &&
      !retainedWorkspaceNativeSession(run, source, prior, (id) =>
        history.find((candidate) => candidate.id === id),
      ))
  )
    throw new Error(
      'WARM review unavailable: retained session is missing, foreign or incompatible',
    );
  context.session = {
    mode,
    continuity: 'resumed',
    reviewId: reviewer.reviewId,
    repository: context.repository,
    prNumber: context.prNumber,
    lastReviewedHeadSha: context.priorReviewedHeadSha,
    priorRunId: source.id,
    priorSessionId: reviewer.runnerSessionId,
    sessionId: reviewer.runnerSessionId,
    effort: reviewer.effort ?? null,
  };
}

/**
 * Bind a standalone report to its source and conversation. These results do not
 * certify publication-package bytes; the last head anchors the next PR review.
 */
export function bindWorkspaceReviewResult(run: Run, result: RunReviewResult): RunReviewResult {
  const reviewer = run.agentContexts?.find((context) => context.id === 'review');
  const subject = run.reviewWorkspaceSubject;
  const pr = reviewPRIdentity({ ticketOrPr: run.ticketOrPr, prWork: run.prWork });
  if (!reviewer?.reviewId || !reviewer.runnerSessionId || !subject || !pr) return result;
  if (
    result.reviewSnapshot?.source === 'unavailable' ||
    pr.repository.toLowerCase() !== subject.repository.toLowerCase() ||
    (result.reviewSnapshot?.headSha && result.reviewSnapshot.headSha !== subject.headSha)
  )
    throw new Error('Reviewer result does not match its frozen repository/head');
  if (
    result.session &&
    (result.session.reviewId !== reviewer.reviewId ||
      result.session.sessionId !== reviewer.runnerSessionId)
  )
    throw new Error('Reviewer result has conflicting conversation or lineage identity');
  const prior = run.repeatReviewContext?.session;
  const mode = resolveReviewMode({ run });
  if (mode === 'warm' && prior?.priorSessionId !== reviewer.runnerSessionId)
    throw new Error('WARM reviewer did not preserve its retained conversation');
  return {
    ...result,
    reviewSnapshot: result.reviewSnapshot ?? {
      source: 'github-pr',
      capturedAt: subject.capturedAt,
      baseSha: subject.baseSha,
      headSha: subject.headSha,
    },
    session: {
      mode,
      continuity: mode === 'warm' ? 'resumed' : 'fresh',
      reviewId: reviewer.reviewId,
      sessionId: reviewer.runnerSessionId,
      repository: subject.repository,
      prNumber: pr.prNumber,
      lastReviewedHeadSha: subject.headSha,
      runner: reviewer.runner ?? undefined,
      model: reviewer.model,
      effort: reviewer.effort ?? run.effort ?? null,
      ...(prior?.priorRunId ? { priorRunId: prior.priorRunId } : {}),
      ...(prior?.priorSessionId ? { priorSessionId: prior.priorSessionId } : {}),
      ...(prior?.fallback ? { fallback: prior.fallback } : {}),
    },
  };
}
