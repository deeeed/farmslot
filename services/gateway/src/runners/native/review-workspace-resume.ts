import { setTimeout as delay } from 'node:timers/promises';

import {
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_READ,
  NATIVE_WORKER_RESUME,
  type NativeWorkerLaunch,
} from '@farmslot/agent-runtime/native';
import {
  isNativeHostNotReadyError,
  isNativeHostReplyUnknownError,
  isNativeHostVersionSkewError,
  preservedNativeHostCode,
} from '@farmslot/agent-runtime/native/host-unavailable';
import {
  type AgentContext,
  nativeProfileSessionParams,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeWorkerSessionBinding,
  type ReviewInterdiffReceipt,
  type ReviewWorkspaceBinding,
  type Run,
} from '@farmslot/protocol';
import { resolveReviewMode } from '@farmslot/review-dispatch';

import { isNodeTransportUnavailableError } from '../../fleet/node-rpc.js';

import { classifyRunnerAuthRequiredError } from './auth-preflight.js';
import { resumeNativeWorkerCallWithSkewWait } from './host-skew-launch.js';
import { resolveNativeHostSkewWaitBudgetMs } from './host-wait.js';
import { routeNativeExecution } from './node.js';
import { fallbackWarmReviewWorkspaceToFreshSession } from './review-workspace-fallback.js';
import { transferReviewWorkspaceHandoff } from './review-workspace-handoff.js';
import { assertNativeWorkerSnapshot } from './worker-control.js';
import { NativeWorkerOperationUncertainError } from './worker-error.js';

function bindingTarget(binding: NativeWorkerSessionBinding) {
  return {
    sessionId: binding.sessionId,
    executionNodeId: binding.executionNodeId,
    leaseId: binding.leaseId,
  };
}

/** Observe a newly resumed generation until startup settles (ready or terminal). */
async function awaitResumedSessionReady(
  binding: NativeWorkerSessionBinding,
  observed: NativeSessionReadResult,
  resumeSessionId: string,
  deadline: number,
  assertCurrent: () => void,
  route: (owner: string, method: string, params: Record<string, unknown>) => Promise<unknown>,
): Promise<NativeSessionInfo> {
  const resumedGeneration = observed.session.generation;
  let current = observed;
  for (;;) {
    assertNativeWorkerSnapshot({ ...binding, generation: resumedGeneration }, current);
    if (current.session.nativeSessionId !== resumeSessionId)
      throw new Error('Static review continuation changed its retained conversation');
    if (current.session.state !== 'starting') return current.session;
    assertCurrent();
    if (Date.now() >= deadline)
      throw new NativeWorkerOperationUncertainError(
        'launch',
        'Native reviewer resume is still starting; its recovery reservation is retained for reconciliation.',
        new Error('Native reviewer session remained in starting state past launch deadline'),
      );
    await delay(Math.min(1000, deadline - Date.now()));
    current = (await route(
      binding.ownerPrincipalId,
      NATIVE_WORKER_READ,
      bindingTarget(binding),
    )) as NativeSessionReadResult;
  }
}

/** Inspect host state and checkpoint recovery before resuming a stopped native workspace session. */
export async function prepareReviewWorkspaceResume(input: {
  runId: string;
  context: AgentContext;
  binding: NativeWorkerSessionBinding;
  resumeCommandId: string | undefined;
  deadline: number;
  assertCurrent: () => void;
  route: (owner: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
  saveContext: (
    runId: string,
    patch: Partial<AgentContext>,
    expected: NativeWorkerSessionBinding,
  ) => Promise<AgentContext>;
}): Promise<{
  context: AgentContext;
  binding: NativeWorkerSessionBinding;
  resumeSessionId?: string;
  continueLive?: NativeSessionInfo;
  hadPriorRecovery?: boolean;
}> {
  let { context, binding } = input;
  if (!input.resumeCommandId) return { context, binding };
  let saved: NativeSessionReadResult | undefined;
  try {
    saved = (await input.route(
      binding.ownerPrincipalId,
      NATIVE_WORKER_READ,
      bindingTarget(binding),
    )) as NativeSessionReadResult;
  } catch (error) {
    if (!isNativeHostNotReadyError(error) || !context.runnerSessionId || !binding.generation)
      throw error;
  }
  const resumeSessionId = context.runnerSessionId ?? saved?.session.nativeSessionId;
  if (!resumeSessionId || !binding.generation)
    throw new Error('The exact retained native conversation is unavailable');
  if (binding.recovery) {
    if (saved && saved.session.generation !== binding.recovery.fromGeneration) {
      const settled = await awaitResumedSessionReady(
        binding,
        saved,
        resumeSessionId,
        input.deadline,
        input.assertCurrent,
        input.route,
      );
      return { context, binding, resumeSessionId, continueLive: settled, hadPriorRecovery: true };
    }
    return { context, binding, resumeSessionId, hadPriorRecovery: true };
  }
  if (saved) {
    assertNativeWorkerSnapshot(binding, saved);
    if (!saved.session.processStopped)
      return { context, binding, resumeSessionId, continueLive: saved.session };
  }
  context = await input.saveContext(
    input.runId,
    {
      nativeSession: {
        ...binding,
        recovery: {
          fromGeneration: binding.generation,
          commandId: input.resumeCommandId,
          requestedAt: new Date().toISOString(),
        },
      },
    },
    binding,
  );
  return { context, binding: structuredClone(context.nativeSession!), resumeSessionId };
}

async function reconcileConcurrentResume(
  binding: NativeWorkerSessionBinding,
  fromGeneration: string,
  resumeSessionId: string,
  deadline: number,
  assertCurrent: () => void,
  route: (owner: string, method: string, params: Record<string, unknown>) => Promise<unknown>,
): Promise<NativeSessionInfo | undefined> {
  let saved: NativeSessionReadResult;
  try {
    saved = (await route(
      binding.ownerPrincipalId,
      NATIVE_WORKER_READ,
      bindingTarget(binding),
    )) as NativeSessionReadResult;
  } catch (error) {
    throw new NativeWorkerOperationUncertainError(
      'launch',
      'Native reviewer resume outcome could not be observed after a conflicting retry; reservation is retained for reconciliation.',
      error,
    );
  }
  if (saved.session.generation === fromGeneration) return undefined;
  return awaitResumedSessionReady(binding, saved, resumeSessionId, deadline, assertCurrent, route);
}

/**
 * Resume a stopped native workspace session, reconciling host generation before any
 * retry (and on race conflicts after an uncertain attempt) so a committed resume never fails.
 */
export async function resumeReviewWorkspaceSession(input: {
  runId?: string;
  binding: NativeWorkerSessionBinding;
  resumeCommandId: string;
  resumeSessionId: string;
  hadPriorRecovery?: boolean;
  runner: string;
  model: string;
  cwd: string;
  launch: NativeWorkerLaunch;
  deadline: number;
  assertCurrent: () => void;
  route: (owner: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
}): Promise<{ session: NativeSessionInfo }> {
  const { binding, resumeCommandId, resumeSessionId, runner, model, cwd, launch, deadline } = input;
  const fromGeneration = binding.recovery?.fromGeneration ?? binding.generation;
  if (!fromGeneration) throw new Error('The exact retained native conversation is unavailable');
  let uncertainAttempt = Boolean(input.hadPriorRecovery);
  for (;;) {
    input.assertCurrent();
    try {
      const resumeParams = {
        ...bindingTarget(binding),
        ...nativeProfileSessionParams(binding.profile),
        runner,
        model,
        cwd,
        launch,
        generation: fromGeneration,
        commandId: resumeCommandId,
        resumeSessionId,
      };
      if (uncertainAttempt) {
        return (await routeNativeExecution(
          binding.ownerPrincipalId,
          NATIVE_WORKER_RESUME,
          resumeParams,
        )) as { session: NativeSessionInfo };
      }
      const skewBudgetMs = Math.min(
        resolveNativeHostSkewWaitBudgetMs(),
        Math.max(0, deadline - Date.now()),
      );
      return await resumeNativeWorkerCallWithSkewWait({
        runId: input.runId ?? '',
        owner: binding.ownerPrincipalId,
        executionNodeId: binding.executionNodeId,
        method: NATIVE_WORKER_RESUME,
        params: resumeParams,
        budgetMs: skewBudgetMs,
        assertCurrent: input.assertCurrent,
        checkCancel: input.assertCurrent,
        route: routeNativeExecution,
      });
    } catch (error) {
      const uncertainReply =
        isNodeTransportUnavailableError(error) || isNativeHostReplyUnknownError(error);
      if (!uncertainReply) {
        if (uncertainAttempt) {
          const reconciled = await reconcileConcurrentResume(
            binding,
            fromGeneration,
            resumeSessionId,
            deadline,
            input.assertCurrent,
            input.route,
          );
          if (reconciled) return { session: reconciled };
        }
        throw error;
      }
      uncertainAttempt = true;
      input.assertCurrent();
      if (Date.now() >= deadline)
        throw new NativeWorkerOperationUncertainError(
          'launch',
          'Native reviewer observation is unavailable; its owned reservation is retained for reconciliation.',
          error,
        );
      await delay(Math.min(1000, deadline - Date.now()));
      const saved = (await input.route(
        binding.ownerPrincipalId,
        NATIVE_WORKER_READ,
        bindingTarget(binding),
      )) as NativeSessionReadResult;
      if (saved.session.generation !== fromGeneration) {
        return {
          session: await awaitResumedSessionReady(
            binding,
            saved,
            resumeSessionId,
            deadline,
            input.assertCurrent,
            input.route,
          ),
        };
      }
      assertNativeWorkerSnapshot(binding, saved);
      if (!saved.session.processStopped) return { session: saved.session };
    }
  }
}

export type ReviewWorkspaceStartOutcome =
  | {
      kind: 'started';
      context: AgentContext;
      binding: NativeWorkerSessionBinding;
      created: { session: NativeSessionInfo };
      resumeSessionId?: string;
    }
  | { kind: 'fallback-fresh' };

async function handleStoppedCreatedSession(input: {
  runId: string;
  workspace: ReviewWorkspaceBinding;
  binding: NativeWorkerSessionBinding;
  runner: string;
  session: NativeSessionInfo;
  isWarmHandoff: boolean;
  interdiff?: ReviewInterdiffReceipt;
  check: () => Promise<Run>;
}): Promise<'fallback-fresh'> {
  const { runId, workspace, binding, runner, session, isWarmHandoff, interdiff, check } = input;
  const stopped = Boolean(session.processStopped || !session.processPid);
  if (stopped) {
    const authError = classifyRunnerAuthRequiredError({
      errorCode: session.errorCode,
      errorUserAction: session.errorUserAction,
      runner,
      node: binding.executionNodeId,
      profileId: binding.profile?.profileId,
      detail: session.error,
    });
    if (authError) throw authError;
    if (isWarmHandoff) {
      const reason = session.error || session.recovery || 'No startup diagnostic was reported';
      await fallbackWarmReviewWorkspaceToFreshSession({
        runId,
        workspace,
        binding,
        createdGeneration: session.generation,
        interdiff,
        detail: `Retained native reviewer ${session.state} during resume (${reason}); reviewing the retained delta in a fresh session.`,
        check,
      });
      return 'fallback-fresh';
    }
  }
  throw new Error(
    `Static review native ${runner} session on ${binding.executionNodeId} ${session.state}: ${session.error || session.recovery || 'No startup diagnostic was reported'}`,
  );
}

export interface ReviewWorkspaceStartInput {
  run: Run;
  workspace: ReviewWorkspaceBinding;
  context: AgentContext;
  binding: NativeWorkerSessionBinding;
  runner: string;
  model: string;
  launch: NativeWorkerLaunch;
  digest: string;
  resumeCommandId: string | undefined;
  explicitResume: boolean;
  interdiff?: ReviewInterdiffReceipt;
  deadline: number;
  assertCurrent: () => void;
  check: () => Promise<Run>;
  route: (owner: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
  saveContext: (
    runId: string,
    patch: Partial<AgentContext>,
    expected: NativeWorkerSessionBinding,
  ) => Promise<AgentContext>;
}

function ensureReviewWorkspaceSession(
  input: ReviewWorkspaceStartInput,
  binding: NativeWorkerSessionBinding,
): Promise<{ session: NativeSessionInfo }> {
  const { run, workspace, runner, model, launch, deadline, assertCurrent, route } = input;
  return resumeNativeWorkerCallWithSkewWait({
    runId: run.id,
    owner: binding.ownerPrincipalId,
    executionNodeId: binding.executionNodeId,
    method: NATIVE_WORKER_ENSURE,
    params: {
      ...bindingTarget(binding),
      ...nativeProfileSessionParams(binding.profile),
      runner,
      model,
      cwd: workspace.checkoutPath,
      launch,
    },
    budgetMs: Math.min(resolveNativeHostSkewWaitBudgetMs(), Math.max(0, deadline - Date.now())),
    assertCurrent,
    checkCancel: assertCurrent,
    route,
  });
}

/**
 * Transfer (when WARM), resume or ensure the native workspace worker.
 * Confirmed WARM resume refusals confirm stop and transition to a fresh COLD-delta reservation.
 */
export async function startOrResumeReviewWorkspaceWorker(
  input: ReviewWorkspaceStartInput,
): Promise<ReviewWorkspaceStartOutcome> {
  const { run, workspace, runner, model, launch, digest, resumeCommandId, check, route } = input;
  let { context, binding } = input;
  const isWarmHandoff =
    resolveReviewMode({ run }) === 'warm' &&
    !input.explicitResume &&
    Boolean(binding.handoffFrom) &&
    !binding.acceptedAt;
  let created: { session: NativeSessionInfo };
  let resumeSessionId: string | undefined;
  try {
    if (binding.handoffFrom && !binding.handoffCompletedAt) {
      ({ context, binding } = await transferReviewWorkspaceHandoff({
        runId: run.id,
        workspace,
        binding,
        launch,
        digest,
        deadline: input.deadline,
        assertCurrent: input.assertCurrent,
        route,
        saveContext: input.saveContext,
        check,
      }));
    }
    const prepared = await prepareReviewWorkspaceResume({
      runId: run.id,
      context,
      binding,
      resumeCommandId,
      deadline: input.deadline,
      assertCurrent: input.assertCurrent,
      route,
      saveContext: input.saveContext,
    });
    ({ context, binding } = prepared);
    resumeSessionId = prepared.resumeSessionId;
    created =
      prepared.continueLive && prepared.continueLive.workerLaunchDigest === digest
        ? { session: prepared.continueLive }
        : resumeCommandId && !prepared.continueLive
          ? await resumeReviewWorkspaceSession({
              runId: run.id,
              binding,
              resumeCommandId,
              resumeSessionId: resumeSessionId!,
              hadPriorRecovery: prepared.hadPriorRecovery,
              runner,
              model,
              cwd: workspace.checkoutPath,
              launch,
              deadline: input.deadline,
              assertCurrent: input.assertCurrent,
              route,
            })
          : await ensureReviewWorkspaceSession(input, binding);
  } catch (error) {
    const authError = classifyRunnerAuthRequiredError({
      error,
      runner,
      node: binding.executionNodeId,
      profileId: binding.profile?.profileId,
    });
    if (authError) throw authError;
    if (isNativeHostVersionSkewError(error)) throw error;
    if (preservedNativeHostCode(error)) {
      throw new NativeWorkerOperationUncertainError(
        'launch',
        'Native host is temporarily unavailable; retained reviewer reservation is preserved for reconciliation.',
        error,
      );
    }
    if (
      isWarmHandoff &&
      !(error instanceof NativeWorkerOperationUncertainError) &&
      !isNodeTransportUnavailableError(error)
    ) {
      const detail = error instanceof Error ? error.message : String(error);
      await fallbackWarmReviewWorkspaceToFreshSession({
        runId: run.id,
        workspace,
        binding,
        interdiff: input.interdiff,
        detail: `Retained native reviewer resume was refused (${detail}); reviewing the retained delta in a fresh session.`,
        check,
      });
      return { kind: 'fallback-fresh' };
    }
    throw error;
  }
  assertNativeWorkerSnapshot({ ...binding, generation: created.session.generation }, {
    session: created.session,
  } as NativeSessionReadResult);
  if (!resumeCommandId && binding.generation && binding.generation !== created.session.generation)
    throw new Error('Static review worker generation changed during creation');
  if (['closed', 'failed'].includes(created.session.state)) {
    return {
      kind: await handleStoppedCreatedSession({
        runId: run.id,
        workspace,
        binding,
        runner,
        session: created.session,
        isWarmHandoff,
        interdiff: input.interdiff,
        check,
      }),
    };
  }
  return { kind: 'started', context, binding, created, resumeSessionId };
}
