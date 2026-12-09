import {
  type NativeWorkerSessionBinding,
  type Run,
  sameNativeProfileReference,
  workspaceReviewRoundAdmissionId,
} from '@farmslot/protocol';

import { getRunnerDefinition } from '../runners/registry.js';

export interface ReviewWorkspaceSessionCleanup {
  runnerSessionId?: string;
  format?: 'codex-jsonl';
  path?: string;
  cwd: string;
  cwds?: string[];
  stateDirectory?: string;
  nativeSessionId?: string;
  ownerPrincipalId?: string;
  extraNativeStates?: Array<{
    stateDirectory: string;
    nativeSessionId: string;
    ownerPrincipalId: string;
  }>;
  extraTranscripts?: Array<{
    runnerSessionId: string;
    format: 'codex-jsonl';
    path: string;
  }>;
}

export type WorkspaceNativeCheckRun = Pick<
  Run,
  'transport' | 'nativeProfile' | 'nativeOwnerPrincipalId' | 'reviewWorkspace'
>;

/**
 * Reuse the pending (or fallback-refunded) dispatch round when replaying an
 * unfinished native launch so monitor settles the original admission instead of
 * stranding a pending receipt or dropping a fallback refund.
 */
export function resolveWorkspaceDispatchRound(
  run: Run,
  generation: number,
): { roundGen: number; roundId: string } {
  const priorGen = run.engineState?.workspaceReviewDispatchGeneration;
  const reviewer = run.agentContexts?.find((entry) => entry.id === 'review');
  const native = reviewer?.nativeSession;
  if (
    priorGen !== undefined &&
    run.transport === 'native' &&
    native &&
    !native.acceptedAt &&
    !native.closedAt
  ) {
    const priorRound = workspaceReviewRoundAdmissionId(run, priorGen);
    const settlement = run.reviewRoundSettlements?.[priorRound];
    if (
      run.reviewRoundAdmissions?.includes(priorRound) &&
      (!settlement ||
        settlement.kind === 'pending' ||
        (settlement.kind === 'infrastructure-fallback' &&
          reviewer?.reviewFallback?.reason === 'session-unavailable'))
    )
      return { roundGen: priorGen, roundId: priorRound };
  }
  return { roundGen: generation, roundId: workspaceReviewRoundAdmissionId(run, generation) };
}

export function hasActiveNativeSession(run: Pick<Run, 'agentContexts'>): boolean {
  return (
    run.agentContexts?.some(
      (context) =>
        context.nativeSession &&
        !context.nativeSession.closedAt &&
        !context.nativeSession.releasedAt,
    ) ?? false
  );
}

/** True when a resumed workspace continuation must reuse its predecessor's source checkout. */
export function usesRetainedWorkspaceCwd(
  run: Pick<Run, 'transport' | 'repeatReviewContext' | 'metrics'>,
): boolean {
  if (run.repeatReviewContext?.session?.continuity !== 'resumed') return false;
  if (run.transport === 'native') return true;
  return (
    getRunnerDefinition(run.metrics.runner).sessionContinuation.terminal?.workspace === 'retained'
  );
}

/** Resolve the stopped, unreleased native worker lease that owns the retained conversation. */
export function retainedWorkspaceNativeSession(
  run: Pick<Run, 'nativeOwnerPrincipalId' | 'nativeProfile'>,
  source: Run,
  baseline: Run,
  read?: (id: string) => Run | undefined,
): { run: Run; binding: NativeWorkerSessionBinding } | undefined {
  const baselineReviewer = baseline.agentContexts?.find((candidate) => candidate.id === 'review');
  const visited = new Set<string>();
  let cursor: Run | undefined = source;
  let ownerRun: Run = baseline;
  let binding: NativeWorkerSessionBinding | undefined;
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    const candidate = cursor.agentContexts?.find((entry) => entry.id === 'review')?.nativeSession;
    if (candidate) {
      ownerRun = cursor;
      binding = candidate;
      break;
    }
    const prevId: string | undefined = cursor.reviewWorkspace?.continuedFrom?.runId;
    if (!prevId || cursor.id === baseline.id) break;
    cursor = prevId === baseline.id ? baseline : read?.(prevId);
  }
  if (!binding) {
    ownerRun = baseline;
    binding = baselineReviewer?.nativeSession;
  }
  if (
    !binding ||
    !binding.sessionId ||
    !binding.leaseId ||
    !binding.generation ||
    binding.ownerPrincipalId !== run.nativeOwnerPrincipalId ||
    !binding.closedAt ||
    binding.releasedAt ||
    binding.recovery ||
    !sameNativeProfileReference(run.nativeProfile, binding.profile)
  )
    return undefined;
  if (
    source.reviewWorkspace?.executionNodeId &&
    binding.executionNodeId !== source.reviewWorkspace.executionNodeId
  )
    return undefined;
  const baselineSessionId = baselineReviewer?.nativeSession?.sessionId;
  if (baselineSessionId && binding.sessionId !== baselineSessionId) return undefined;
  return { run: ownerRun, binding };
}

export function nativeReviewerMismatches(
  run: Pick<Run, 'nativeProfile'>,
  prior: Run,
  reviewer: NonNullable<Run['agentContexts']>[number] | undefined,
): string[] {
  const issues: string[] = [];
  if (hasActiveNativeSession(prior)) issues.push('execution not stopped');
  if (
    !sameNativeProfileReference(
      run.nativeProfile,
      reviewer?.nativeSession?.profile ?? prior.nativeProfile,
    )
  )
    issues.push('nativeProfile');
  if (!prior.reviewWorkspace?.transferredTo && reviewer?.nativeSession?.releasedAt)
    issues.push('native session released');
  return issues;
}

export function successorNativeSessionCompatible(
  run: Pick<Run, 'transport' | 'nativeProfile' | 'nativeOwnerPrincipalId'>,
  successor: Run,
  baselineSessionId: string | undefined,
): boolean {
  if (run.transport !== 'native') return true;
  if (hasActiveNativeSession(successor)) return false;
  const successorReviewer = successor.agentContexts?.find((context) => context.id === 'review');
  if (
    !sameNativeProfileReference(
      run.nativeProfile,
      successorReviewer?.nativeSession?.profile ?? successor.nativeProfile,
    )
  )
    return false;
  const nativeSession = successorReviewer?.nativeSession;
  if (!nativeSession) return true;
  return (
    nativeSession.ownerPrincipalId === run.nativeOwnerPrincipalId &&
    (!baselineSessionId || nativeSession.sessionId === baselineSessionId)
  );
}
