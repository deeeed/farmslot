import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { NativeWorkerLaunch } from '@farmslot/agent-runtime/native';
import { NATIVE_SOURCE_UNAVAILABLE } from '@farmslot/agent-runtime/native/host-unavailable';
import {
  type NativeWorkerFilesystemPolicy,
  nativeWorkerLaunchMatchesDigest,
} from '@farmslot/agent-runtime/native/worker-launch';
import {
  type AgentContext,
  isTerminalRunStatus,
  Methods,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeWorkerSessionBinding,
  type ReviewWorkspaceBinding,
  type Run,
} from '@farmslot/protocol';
import { resolveReviewMode } from '@farmslot/review-dispatch';

import { upsertAgentContext } from '../../agents/contexts.js';
import {
  reviewWorkspaceReadOnlyRoots,
  reviewWorkspaceWritableRoots,
} from '../../review-workspaces/skills.js';
import { getAllRuns, getRun, getRunWithArchived, persistRunNow } from '../../runs/store.js';
import { assertNativeRunOwner } from '../../security/native-worker-owner.js';
import { runnerSupportsEffort } from '../registry.js';

import { transferNativeWorkerWithSkewWait } from './host-skew-launch.js';
import { resolveNativeHostSkewWaitBudgetMs } from './host-wait.js';
import { assertNativeWorkerSnapshot } from './worker-control.js';

const CONTEXT_ID = 'review';

function bindingTarget(binding: NativeWorkerSessionBinding) {
  return {
    sessionId: binding.sessionId,
    executionNodeId: binding.executionNodeId,
    leaseId: binding.leaseId,
  };
}

/** Return the command ID that must resume a stopped native session, if any. */
export function workspaceReviewResumeCommandId(
  binding: NativeWorkerSessionBinding,
  explicitResumeCommandId?: string,
): string | undefined {
  return (
    explicitResumeCommandId ??
    (binding.handoffFrom && !binding.acceptedAt ? binding.commandId : undefined)
  );
}

/** Build the initial review context reservation for either a fresh or WARM native workspace run. */
export async function resolveInitialReviewWorkspaceContextPatch(input: {
  run: Run & { reviewWorkspace: ReviewWorkspaceBinding; nativeOwnerPrincipalId: string };
  workspace: ReviewWorkspaceBinding;
  runner: string;
  model: string;
  initialEffort: string | undefined;
  prompt: string;
  check: () => Promise<Run>;
}): Promise<Partial<AgentContext>> {
  if (resolveReviewMode({ run: input.run }) === 'warm') {
    return resolveWarmReviewWorkspaceContextPatch(input);
  }
  const { run, workspace, runner, model, initialEffort, prompt } = input;
  return {
    status: 'launching',
    reviewId: run.repeatReviewContext?.session?.reviewId ?? randomUUID(),
    runner,
    model,
    effort: initialEffort,
    taskFile: path.posix.join(workspace.taskPath, 'TASK.md'),
    signalFile: path.posix.join(workspace.taskPath, 'SIGNAL.json'),
    artifactScope: workspace.artifactPath,
    nativeCommandText: prompt,
    nativeSession: {
      sessionId: randomUUID(),
      leaseId: randomUUID(),
      commandId: randomUUID(),
      executionNodeId: workspace.executionNodeId,
      ownerPrincipalId: run.nativeOwnerPrincipalId,
      profile: run.nativeProfile,
      safetyTier: 'sandboxed',
      effort: initialEffort,
    },
  };
}

/** Load only the runs along the workspace transfer chain using indexed lookups. */
async function loadWorkspaceTransferChain(baselineId: string): Promise<Map<string, Run>> {
  const chain = new Map<string, Run>();
  let cursorId: string | undefined = baselineId;
  while (cursorId && !chain.has(cursorId)) {
    const candidate = await getRunWithArchived(cursorId);
    if (!candidate) break;
    chain.set(candidate.id, candidate);
    cursorId = candidate.reviewWorkspace?.transferredTo?.runId;
  }
  return chain;
}

/** Build the initial review context reservation for a WARM native workspace continuation. */
export async function resolveWarmReviewWorkspaceContextPatch(input: {
  run: Run & { reviewWorkspace: ReviewWorkspaceBinding; nativeOwnerPrincipalId: string };
  workspace: ReviewWorkspaceBinding;
  runner: string;
  model: string;
  prompt: string;
  check: () => Promise<Run>;
}): Promise<Partial<AgentContext>> {
  const { run, workspace, runner, model, prompt, check } = input;
  const [
    { verifiedWarmReviewSessionId },
    { resolveWorkspaceContinuationSource, retainedWorkspaceNativeSession },
  ] = await Promise.all([
    import('../review-tmux.js'),
    import('../../review-workspaces/continuity.js'),
  ]);
  const priorSessionId = verifiedWarmReviewSessionId(run);
  const trace = run.repeatReviewContext?.session;
  const baselineId = run.repeatReviewContext?.priorRunId;
  if (!priorSessionId || !trace?.reviewId || !trace.priorRunId || !baselineId)
    throw new Error('The retained native reviewer has no verified baseline');
  const chain = await loadWorkspaceTransferChain(baselineId);
  await check();
  const baseline = chain.get(baselineId);
  if (!baseline) throw new Error('The retained native reviewer baseline is unavailable');
  const read = (id: string) => chain.get(id);
  const source = resolveWorkspaceContinuationSource(run, baseline, read, trace.reviewId);
  if (
    source.id !== trace.priorRunId ||
    source.reviewWorkspace?.workspaceId !== workspace.workspaceId ||
    source.reviewWorkspace?.checkoutPath !== workspace.checkoutPath ||
    getAllRuns().some(
      (other) =>
        other.id !== run.id &&
        !isTerminalRunStatus(other.status) &&
        other.agentContexts?.some((context) => context.runnerSessionId === priorSessionId),
    )
  )
    throw new Error('The retained native reviewer workspace is unavailable or busy');
  const retained = retainedWorkspaceNativeSession(run, source, baseline, read);
  const baselineReviewer = baseline.agentContexts?.find((candidate) => candidate.id === CONTEXT_ID);
  if (
    !retained ||
    retained.binding.executionNodeId !== workspace.executionNodeId ||
    baselineReviewer?.runnerSessionId !== priorSessionId
  )
    throw new Error('The retained native reviewer session is unavailable');
  const effort = retained.binding.effort ?? baselineReviewer.effort ?? run.effort ?? undefined;
  if (!runnerSupportsEffort(runner, model, effort))
    throw new Error('Selected static review runner/model does not support this effort');
  return {
    status: 'launching',
    reviewId: trace.reviewId,
    runner,
    model,
    effort,
    runnerSessionId: priorSessionId,
    taskFile: path.posix.join(workspace.taskPath, 'TASK.md'),
    signalFile: path.posix.join(workspace.taskPath, 'SIGNAL.json'),
    artifactScope: workspace.artifactPath,
    nativeCommandText: prompt,
    nativeSession: {
      ...retained.binding,
      leaseId: randomUUID(),
      commandId: randomUUID(),
      handoffFrom: {
        runId: retained.run.id,
        contextId: CONTEXT_ID,
        leaseId: retained.binding.leaseId,
      },
      handoffCompletedAt: undefined,
      handoffSourceReleasedAt: undefined,
      closedAt: undefined,
      acceptedAt: undefined,
      recovery: undefined,
      launchDigest: undefined,
      launchRequestedAt: new Date().toISOString(),
      effort,
    },
  };
}

function workspaceFilesystemPolicyFor(
  run: Pick<Run, 'domain'> & { reviewWorkspace: ReviewWorkspaceBinding },
): NativeWorkerFilesystemPolicy {
  return {
    readOnlyRoots: reviewWorkspaceReadOnlyRoots(run.reviewWorkspace),
    writableRoots: reviewWorkspaceWritableRoots(run),
  };
}

/**
 * Resolve the filesystem policy hashed into the host's current worker launch digest.
 * Matches against the observed host digest when reported so a cancelled successor whose
 * transfer landed before `handoffCompletedAt` persisted still selects the committed policy.
 */
async function resolvePreviousWorkspaceFilesystemPolicy(
  fromRunId: string,
  launch: NativeWorkerLaunch,
  hostDigest: string | undefined,
): Promise<NativeWorkerFilesystemPolicy> {
  const visited = new Set<string>();
  let fallback: NativeWorkerFilesystemPolicy | undefined;
  let cursorId: string | undefined = fromRunId;
  while (cursorId && !visited.has(cursorId)) {
    visited.add(cursorId);
    const cursor = await getRunWithArchived(cursorId);
    if (!cursor) break;
    const nativeSession = cursor.agentContexts?.find(
      (candidate) => candidate.id === CONTEXT_ID,
    )?.nativeSession;
    const policy = cursor.reviewWorkspace
      ? workspaceFilesystemPolicyFor({
          domain: cursor.domain,
          reviewWorkspace: cursor.reviewWorkspace,
        })
      : undefined;
    if (
      policy &&
      hostDigest &&
      nativeWorkerLaunchMatchesDigest(hostDigest, { ...launch, filesystemPolicy: policy })
    )
      return policy;
    if (policy && (!nativeSession?.handoffFrom || nativeSession.handoffCompletedAt))
      fallback ??= policy;
    cursorId = nativeSession?.handoffFrom?.runId;
  }
  if (!fallback) throw new Error('Retained native reviewer workspace policy is unavailable');
  return fallback;
}

export async function releaseWorkspaceHandoffSource(
  sourceRunId: string,
  binding: NativeWorkerSessionBinding,
): Promise<void> {
  const from = binding.handoffFrom;
  if (!from) return;
  const sourceRun = getRun(sourceRunId);
  if (!sourceRun) return;
  assertNativeRunOwner(sourceRun);
  if (
    sourceRun.nativeOwnerPrincipalId &&
    sourceRun.nativeOwnerPrincipalId !== binding.ownerPrincipalId
  )
    throw new Error('Native handoff source owner changed');
  const sourceContext = sourceRun.agentContexts?.find((context) => context.id === from.contextId);
  if (
    !sourceContext?.nativeSession ||
    sourceContext.nativeSession.ownerPrincipalId !== binding.ownerPrincipalId ||
    sourceContext.nativeSession.sessionId !== binding.sessionId ||
    sourceContext.nativeSession.leaseId !== from.leaseId
  )
    throw new Error('Retained source binding changed before transfer acknowledgement');
  await upsertAgentContext(
    sourceRun.id,
    sourceContext.role,
    { id: from.contextId },
    {
      resolvePatch: (latest) => {
        if (
          latest?.nativeSession?.sessionId !== binding.sessionId ||
          latest.nativeSession.leaseId !== from.leaseId
        )
          throw new Error('Retained source binding changed during acknowledgement');
        return {
          nativeSession: {
            ...latest.nativeSession,
            releasedAt: latest.nativeSession.releasedAt ?? new Date().toISOString(),
          },
        };
      },
    },
  );
  const latestSource = getRun(sourceRun.id);
  if (latestSource) await persistRunNow(latestSource, 'native review workspace lease released');
}

function isSourceUnavailableError(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === NATIVE_SOURCE_UNAVAILABLE
  );
}

function validateHandoffSnapshot(
  snapshot: NativeSessionReadResult,
  workspace: ReviewWorkspaceBinding,
  binding: NativeWorkerSessionBinding,
  fromLeaseId: string,
): void {
  if (
    snapshot.session.cwd !== workspace.checkoutPath ||
    snapshot.session.generation !== binding.generation ||
    ![fromLeaseId, binding.leaseId].includes(snapshot.session.workerLeaseId ?? '')
  )
    throw new Error('Retained native reviewer execution context changed');
  if (
    snapshot.session.workerLeaseId === fromLeaseId &&
    (!['closed', 'failed'].includes(snapshot.session.state) ||
      !snapshot.session.processStopped ||
      snapshot.pendingRequests.length)
  )
    throw new Error('Retained native reviewer must be confirmed stopped before transfer');
}

async function sendWorkspaceTransfer(
  runId: string,
  binding: NativeWorkerSessionBinding,
  fromLeaseId: string,
  launch: NativeWorkerLaunch,
  previousFilesystemPolicy: NativeWorkerFilesystemPolicy,
  route: (owner: string, method: string, params: Record<string, unknown>) => Promise<unknown>,
  deadline?: number,
  assertCurrent?: () => void,
): Promise<{ session: NativeSessionInfo }> {
  const budgetMs =
    deadline === undefined
      ? resolveNativeHostSkewWaitBudgetMs()
      : Math.min(resolveNativeHostSkewWaitBudgetMs(), Math.max(0, deadline - Date.now()));
  return transferNativeWorkerWithSkewWait({
    runId,
    owner: binding.ownerPrincipalId,
    executionNodeId: binding.executionNodeId,
    params: {
      ...bindingTarget(binding),
      generation: binding.generation,
      leaseId: fromLeaseId,
      launch,
      previousFilesystemPolicy,
    },
    budgetMs,
    assertCurrent,
    checkCancel: assertCurrent,
    route,
  });
}

/** Transfer a stopped retained native reviewer lease onto the successor workspace round. */
export async function transferReviewWorkspaceHandoff(input: {
  runId: string;
  workspace: ReviewWorkspaceBinding;
  binding: NativeWorkerSessionBinding;
  launch: NativeWorkerLaunch;
  digest: string;
  deadline?: number;
  assertCurrent?: () => void;
  route: (owner: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
  saveContext: (
    runId: string,
    patch: Partial<AgentContext>,
    expected: NativeWorkerSessionBinding,
  ) => Promise<AgentContext>;
  check: () => Promise<Run>;
}): Promise<{ context: AgentContext; binding: NativeWorkerSessionBinding }> {
  const {
    runId,
    workspace,
    binding,
    launch,
    digest,
    deadline,
    assertCurrent,
    route,
    saveContext,
    check,
  } = input;
  const from = binding.handoffFrom;
  if (!from || !binding.generation)
    throw new Error('Retained native reviewer handoff lacks its source lease or generation');
  const sourceRun = getRun(from.runId);
  if (sourceRun) assertNativeRunOwner(sourceRun);
  let snapshot: NativeSessionReadResult | undefined;
  try {
    snapshot = (await route(binding.ownerPrincipalId, Methods.NATIVE_SESSION_READ, {
      ...bindingTarget(binding),
      limit: 1,
    })) as NativeSessionReadResult;
  } catch (error) {
    if (!isSourceUnavailableError(error)) throw error;
  }
  await check();
  if (snapshot) validateHandoffSnapshot(snapshot, workspace, binding, from.leaseId);
  const previousFilesystemPolicy = await resolvePreviousWorkspaceFilesystemPolicy(
    from.runId,
    launch,
    snapshot?.session.workerLaunchDigest,
  );
  await check();
  let transferred: { session: NativeSessionInfo };
  try {
    // When the passive read reported NATIVE_SOURCE_UNAVAILABLE, NATIVE_WORKER_TRANSFER
    // starts the host and loads the saved journal while keeping public reads passive.
    transferred = await sendWorkspaceTransfer(
      runId,
      binding,
      from.leaseId,
      launch,
      previousFilesystemPolicy,
      route,
      deadline,
      assertCurrent,
    );
  } catch (error) {
    if (snapshot) throw error;
    // The transfer attempt started the host; inspect the journal digest once in case
    // an interrupted predecessor committed a different sibling task policy.
    let started: NativeSessionReadResult;
    try {
      started = (await route(binding.ownerPrincipalId, Methods.NATIVE_SESSION_READ, {
        ...bindingTarget(binding),
        limit: 1,
      })) as NativeSessionReadResult;
    } catch {
      throw error;
    }
    await check();
    validateHandoffSnapshot(started, workspace, binding, from.leaseId);
    const matchedPolicy = await resolvePreviousWorkspaceFilesystemPolicy(
      from.runId,
      launch,
      started.session.workerLaunchDigest,
    );
    if (isDeepStrictEqual(matchedPolicy, previousFilesystemPolicy)) throw error;
    await check();
    transferred = await sendWorkspaceTransfer(
      runId,
      binding,
      from.leaseId,
      launch,
      matchedPolicy,
      route,
      deadline,
      assertCurrent,
    );
  }
  assertNativeWorkerSnapshot(binding, { session: transferred.session } as NativeSessionReadResult);
  await releaseWorkspaceHandoffSource(from.runId, binding);
  const context = await saveContext(
    runId,
    {
      nativeSession: {
        ...binding,
        launchDigest:
          transferred.session.workerLaunchDigest === digest ? digest : binding.launchDigest,
        handoffCompletedAt: new Date().toISOString(),
      },
    },
    binding,
  );
  await check();
  return { context, binding: structuredClone(context.nativeSession!) };
}
