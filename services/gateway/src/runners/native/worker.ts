import { randomUUID } from 'node:crypto';
import path from 'node:path';

import {
  NATIVE_WORKER_CANCEL,
  NATIVE_WORKER_CLOSE,
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_SEND,
  NATIVE_WORKER_STATE,
  NATIVE_WORKER_TRANSFER,
  type NativeWorkerCancelResult,
} from '@farmslot/agent-runtime/native';
import {
  isNativeHostNotReadyError,
  isNativeHostUnavailableError,
} from '@farmslot/agent-runtime/native/host-unavailable';
import { effectiveModelQuestions } from '@farmslot/agent-runtime/native/model-questions';
import {
  nativeWorkerLaunchDigest,
  nativeWorkerLaunchMatchesDigest,
} from '@farmslot/agent-runtime/native/worker-launch';
import {
  type AgentContext,
  type AgentRole,
  contextIdFor,
  isTerminalRunStatus,
  Methods,
  nativeProfileSessionParams,
  type NativeSessionInfo,
  type NativeSessionListResult,
  type NativeSessionReadResult,
  type NativeSessionSendResult,
  nativeWorkerBindingIsHeld,
  type NativeWorkerSessionBinding,
  primaryRoleForFlow,
  type SafetyTier,
  sameNativeProfileReference,
} from '@farmslot/protocol';

import { TERMINAL_AGENT_STATUSES, upsertAgentContext } from '../../agents/contexts.js';
import { resolveNativeContext } from '../../agents/native-context.js';
import {
  executionNodeMatchesSlot,
  isLocal,
  loadSlotVars,
  type ProjectVars,
  type RawProjectJson,
  readSlotRow,
  updateSlotStatusIf,
} from '../../core/index.js';
import { slotRealpath } from '../../core/slot-io.js';
import { shellQuote } from '../../core/tmux.js';
import { withRunTransition } from '../../run-lifecycle/transition-coordinator.js';
import { getAllRuns, getRun, persistRunNow, updateRun } from '../../runs/store.js';
import { assertNativeRunOwner } from '../../security/native-worker-owner.js';
import { currentSessionOriginator } from '../../security/work-originator.js';
import { runTaskLibraries } from '../../tasks/pinned-libraries.js';
import { unwatchContext, watchContext } from '../../tasks/watcher.js';
import {
  explicitPiHarnessProfileForRun,
  modelQuestionsForRun,
  RUNNER_LAUNCH_READY_TIMEOUT_MS,
} from '../launch-command.js';

import { assertNativeRunnerAuthReady, classifyRunnerAuthRequiredError } from './auth-preflight.js';
import { waitForNativeHostReady } from './host-wait.js';
import { routeNativeExecution } from './node.js';
import { nativeReviewerOwner } from './review-owner.js';
import {
  clearNativeWorkerStopUnconfirmed,
  type ExpectedNativeStopIntent,
} from './stop-unconfirmed.js';
import { clearSettledWorkerError } from './worker-control.js';
import { NativeSlotOwnershipError, NativeWorkerOperationUncertainError } from './worker-error.js';
import { prepareNativeWorkerLaunch } from './worker-launch.js';
import {
  inspectNativeWorkerProfile,
  nativeWorkerProfileForRunner,
  nativeWorkerProfileMatches,
} from './worker-profile.js';

function ownedRun(runId: string, reviewAdmission = false) {
  const run = getRun(runId);
  if (
    !run ||
    (run.transport !== 'native' &&
      !reviewAdmission &&
      !run.agentContexts?.some((context) => context.nativeSession))
  )
    throw new Error('Native worker dispatch requires an owned native run');
  assertNativeRunOwner(run);
  return run;
}

function runnable(
  runId: string,
  slotId: string,
  allowOperatorWait = false,
  reviewAdmission = false,
) {
  const run = ownedRun(runId, reviewAdmission);
  if (
    run.slotId !== slotId ||
    isTerminalRunStatus(run.status) ||
    (!allowOperatorWait && ['paused', 'blocked'].includes(run.status))
  )
    throw new Error('Native worker run is no longer admitted for input');
  return run;
}

function target(binding: NativeWorkerSessionBinding) {
  return { sessionId: binding.sessionId, executionNodeId: binding.executionNodeId };
}

function checkedSession(info: NativeSessionInfo, binding: NativeWorkerSessionBinding) {
  if (
    info.id !== binding.sessionId ||
    info.executionNodeId !== binding.executionNodeId ||
    info.ownerPrincipalId !== binding.ownerPrincipalId ||
    info.workerLeaseId !== binding.leaseId ||
    info.resultSchema !== binding.resultSchema ||
    !nativeWorkerProfileMatches(info, binding)
  )
    throw new Error('Native worker session identity or task lease changed');
  if (binding.generation && info.generation !== binding.generation)
    throw new Error('Native worker generation changed; reconcile recovery before continuing');
  return info;
}

async function finishNativeHandoffSource(
  destinationRunId: string,
  binding: NativeWorkerSessionBinding,
  slotId: string,
  machineTransitionHeld = false,
): Promise<void> {
  const from = binding.handoffFrom;
  if (!from) return;
  const sourceRun = getRun(from.runId);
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
  await unwatchContext(slotId, from.contextId, { expectedRunId: sourceRun.id });
  await upsertAgentContext(
    sourceRun.id,
    sourceContext.role,
    { id: from.contextId },
    {
      mirrorIf: (slot) => slot.current_run_id === sourceRun.id,
      resolvePatch: (latest) => {
        if (
          latest?.nativeSession?.sessionId !== binding.sessionId ||
          latest.nativeSession.leaseId !== from.leaseId
        )
          throw new Error('Retained source binding changed during acknowledgement');
        return {
          status: 'complete',
          nativeSession: {
            ...latest.nativeSession,
            releasedAt: latest.nativeSession.releasedAt ?? new Date().toISOString(),
          },
        };
      },
    },
  );
  await persistRunNow(ownedRun(sourceRun.id), 'native task lease released');
  if (sourceRun.transport === 'native' && sourceRun.id !== destinationRunId) {
    if (!isTerminalRunStatus(sourceRun.status)) {
      const { runCancel, runCancelTransitionLocked } =
        await import('../../methods/run/lifecycle-control.js');
      const params = { runId: sourceRun.id, reason: `Worker handed to run ${destinationRunId}` };
      const { withRunTransitionWhileMachineHeld } =
        await import('../../run-lifecycle/transition-coordinator.js');
      const result = machineTransitionHeld
        ? await withRunTransitionWhileMachineHeld(sourceRun.id, () =>
            runCancelTransitionLocked(params),
          )
        : await runCancel(params);
      if (result.effects?.some((effect) => effect.status === 'failed'))
        throw new Error('Retained source run did not finish its cancellation effects');
    }
    // Even if an earlier `runCancel` already marked the source run terminal before one of
    // its native worker cleanup effects failed, require every remaining source worker on the
    // source run to confirm stop before acknowledging `handoffSourceReleasedAt`.
    const freshSourceRun = ownedRun(sourceRun.id);
    if (
      freshSourceRun.agentContexts?.some(
        (ctx) =>
          ctx.id !== from.contextId &&
          ctx.role === 'review' &&
          Boolean(ctx.nativeSession?.stopUnconfirmedAt) &&
          !ctx.nativeSession?.releasedAt,
      )
    ) {
      const { reconcileUnconfirmedReviewStops } =
        await import('../../review/reconcile-unconfirmed-stops.js');
      await reconcileUnconfirmedReviewStops(sourceRun.id, { machineTransitionHeld });
    }
    const postReviewSourceRun = ownedRun(sourceRun.id);
    const remainingSourceWorkers = [
      ...(postReviewSourceRun.agentContexts ?? []).filter(
        (ctx) =>
          ctx.id !== from.contextId &&
          ctx.nativeSession &&
          !ctx.nativeSession.releasedAt &&
          (nativeWorkerBindingIsHeld(ctx.nativeSession) ||
            Boolean(ctx.nativeSession.stopUnconfirmedAt)),
      ),
    ].reverse();
    for (const remaining of remainingSourceWorkers) {
      await cancelNativeWorkerContext(sourceRun.id, remaining, { machineTransitionHeld });
    }
  }
}

function bindingMatchesStopIntent(
  session: NativeWorkerSessionBinding | undefined,
  expectedStopIntent: ExpectedNativeStopIntent | undefined,
): boolean {
  if (!expectedStopIntent) return true;
  if (!session) return false;
  if (
    session.sessionId !== expectedStopIntent.sessionId ||
    session.leaseId !== expectedStopIntent.leaseId ||
    session.stopUnconfirmedAt !== expectedStopIntent.stopUnconfirmedAt
  ) {
    return false;
  }
  if (expectedStopIntent.generation !== undefined) {
    const matchesCurrent = session.generation === expectedStopIntent.generation;
    const matchesRecoveryFrom = session.recovery?.fromGeneration === expectedStopIntent.generation;
    if (!matchesCurrent && !matchesRecoveryFrom) return false;
  }
  return true;
}

export async function cancelNativeWorkerContext(
  runId: string,
  context: AgentContext,
  options: {
    machineTransitionHeld?: boolean;
    keepStopUnconfirmedMarker?: boolean;
    expectedStopIntent?: ExpectedNativeStopIntent;
  } = {},
): Promise<{ confirmed: boolean; generation?: string }> {
  const run = ownedRun(runId);
  const selected = run.agentContexts?.find((item) => item.id === context.id);
  const resolved = resolveNativeContext(run, selected);
  if (selected?.nativeSessionOwner && !resolved)
    throw new Error('Native subtask no longer references its worker lease');
  const current = resolved?.owner;
  if (current) context = current;
  const initialBinding = current?.nativeSession;
  if (!initialBinding || initialBinding.releasedAt) {
    return options.expectedStopIntent ? { confirmed: false } : { confirmed: true };
  }
  if (!bindingMatchesStopIntent(initialBinding, options.expectedStopIntent)) {
    return { confirmed: false };
  }
  const finishAndAcknowledgeSourceHandoff = async (targetBinding: NativeWorkerSessionBinding) => {
    if (
      !targetBinding.handoffFrom ||
      targetBinding.handoffCompletedAt ||
      targetBinding.handoffSourceReleasedAt
    )
      return;
    if (!current?.slotId) throw new Error('Retained slot handoff has no owned slot');
    await finishNativeHandoffSource(
      runId,
      targetBinding,
      current.slotId,
      options.machineTransitionHeld,
    );
    await upsertAgentContext(
      runId,
      context.role,
      { id: context.id },
      {
        mirrorIf: (slot) => slot.current_run_id === runId,
        resolvePatch: (latest) =>
          latest?.nativeSession?.sessionId === targetBinding.sessionId &&
          latest.nativeSession.leaseId === targetBinding.leaseId &&
          latest.nativeSession.generation === targetBinding.generation
            ? {
                nativeSession: {
                  ...latest.nativeSession,
                  handoffSourceReleasedAt:
                    latest.nativeSession.handoffSourceReleasedAt ?? new Date().toISOString(),
                },
              }
            : null,
      },
    );
    await persistRunNow(ownedRun(runId), 'native worker stop handoff acknowledged');
  };
  if (initialBinding.closedAt && !initialBinding.recovery) {
    await finishAndAcknowledgeSourceHandoff(initialBinding);
    if (!options.keepStopUnconfirmedMarker && context.role !== 'review') {
      await clearNativeWorkerStopUnconfirmed(runId, context);
    }
    return { confirmed: true, generation: initialBinding.generation };
  }
  let binding: NativeWorkerSessionBinding = initialBinding;
  const readRecoveryForStop = async () => {
    const before = binding;
    const snapshot = (await routeNativeExecution(
      before.ownerPrincipalId,
      Methods.NATIVE_SESSION_READ,
      { ...target(before), limit: 1 },
    )) as NativeSessionReadResult;
    checkedSession(snapshot.session, { ...before, generation: snapshot.session.generation });
    if (snapshot.session.nativeSessionId !== current?.runnerSessionId)
      throw new Error('Native recovery stop returned another conversation');
    if (snapshot.session.generation !== before.generation) {
      if (before.recovery?.fromGeneration !== before.generation)
        throw new Error('Native generation changed without the expected recovery intent');
      const saved = await upsertAgentContext(
        runId,
        context.role,
        { id: context.id },
        {
          mirrorIf: (slot) => slot.current_run_id === runId,
          resolvePatch: (latest) => {
            if (
              !latest?.nativeSession ||
              latest.nativeSession.generation !== before.generation ||
              latest.nativeSession.leaseId !== before.leaseId ||
              latest.nativeSession.sessionId !== before.sessionId ||
              latest.nativeSession.recovery?.commandId !== before.recovery?.commandId
            )
              throw new Error('Native recovery changed during stop reconciliation');
            return {
              nativeSession: {
                ...latest.nativeSession,
                generation: snapshot.session.generation,
                closedAt: undefined,
              },
            };
          },
        },
      );
      binding = saved!.nativeSession!;
      await persistRunNow(ownedRun(runId), 'native recovery stop generation');
    }
    return snapshot;
  };
  if (binding.recovery) await readRecoveryForStop();
  if (binding.launchRequestedAt) {
    let stopped = false;
    // A recovery can establish at most one successor generation before its
    // operation fence reaches the host. Reconcile that race once, then fail closed.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (options.expectedStopIntent) {
        const latestSession = getRun(runId)?.agentContexts?.find(
          (item) => item.id === context.id,
        )?.nativeSession;
        if (
          !latestSession ||
          latestSession.sessionId !== options.expectedStopIntent.sessionId ||
          latestSession.leaseId !== options.expectedStopIntent.leaseId ||
          latestSession.stopUnconfirmedAt !== options.expectedStopIntent.stopUnconfirmedAt ||
          latestSession.generation !== binding.generation
        ) {
          return { confirmed: false };
        }
      }
      const before = binding;
      const result = (await routeNativeExecution(before.ownerPrincipalId, NATIVE_WORKER_CANCEL, {
        ...target(before),
        generation: before.generation,
        leaseId: before.leaseId,
        ...(before.recovery ? { resumeCommandId: before.recovery.commandId } : {}),
        ...(!before.handoffCompletedAt && before.handoffFrom
          ? { sourceLeaseId: before.handoffFrom.leaseId }
          : {}),
      })) as NativeWorkerCancelResult;
      if (
        (result.cancelled !== true &&
          !(before.recovery && result.reason === 'generation-changed')) ||
        result.sessionId !== before.sessionId ||
        result.leaseId !== before.leaseId
      )
        throw new Error('Native worker stop is unconfirmed');
      const session = before.recovery ? (await readRecoveryForStop()).session : result.session;
      if (before.recovery && session!.generation !== before.generation) continue;
      if (!result.cancelled)
        throw new Error('Native cancellation generation change was not confirmed');
      if (
        session &&
        (!['closed', 'failed'].includes(session.state) ||
          (session.processPid && !session.processStopped))
      )
        throw new Error('Native worker process cleanup is unconfirmed');
      stopped = true;
      break;
    }
    if (!stopped) throw new Error('Native recovery generation did not settle during cancellation');
  }
  let patched = false;
  await upsertAgentContext(
    runId,
    context.role,
    { id: context.id },
    {
      mirrorIf: (slot) => slot.current_run_id === runId,
      resolvePatch: (latest) => {
        if (
          options.expectedStopIntent &&
          (!latest?.nativeSession ||
            latest.nativeSession.sessionId !== options.expectedStopIntent.sessionId ||
            latest.nativeSession.leaseId !== options.expectedStopIntent.leaseId ||
            latest.nativeSession.stopUnconfirmedAt !==
              options.expectedStopIntent.stopUnconfirmedAt ||
            latest.nativeSession.generation !== binding.generation)
        ) {
          return null;
        }
        if (
          !latest?.nativeSession ||
          latest.nativeSession.sessionId !== binding.sessionId ||
          latest.nativeSession.leaseId !== binding.leaseId ||
          latest.nativeSession.generation !== binding.generation ||
          latest.nativeSession.recovery?.commandId !== binding.recovery?.commandId
        )
          throw new Error('Native worker binding changed during stop');
        patched = true;
        return {
          nativeSession: {
            ...latest.nativeSession,
            closedAt: new Date().toISOString(),
            ...(latest.nativeSession.recovery
              ? { recoveryEpoch: (latest.nativeSession.recoveryEpoch ?? 0) + 1 }
              : {}),
            recovery: undefined,
          },
          status: TERMINAL_AGENT_STATUSES.has(latest.status) ? latest.status : 'idle',
          completedAt: latest.completedAt ?? new Date().toISOString(),
        };
      },
    },
  );
  if (!patched) {
    return { confirmed: false };
  }
  await persistRunNow(ownedRun(runId), 'native worker stop');
  await finishAndAcknowledgeSourceHandoff(binding);
  if (!options.keepStopUnconfirmedMarker && context.role !== 'review') {
    await clearNativeWorkerStopUnconfirmed(runId, context);
  }
  return { confirmed: true, generation: binding.generation };
}

export async function cancelNativeRunWorkers(
  runId: string,
  options: { machineTransitionHeld?: boolean } = {},
): Promise<void> {
  const run = getRun(runId);
  if (!run) throw new Error('Native worker run not found');
  assertNativeRunOwner(run);
  for (const context of run.agentContexts ?? [])
    if (context.nativeSession) await cancelNativeWorkerContext(run.id, context, options);
}

/** Retire only run-owned native workers on the reused slot; standalone Copilot sessions are separate. */
export function assertNativeSlotReplacementOwner(slotId: string, incomingRunId?: string): void {
  const actor = currentSessionOriginator();
  const incoming = incomingRunId ? getRun(incomingRunId) : null;
  const principalId =
    actor.kind === 'principal'
      ? actor.principalId
      : (incoming?.nativeOwnerPrincipalId ?? incoming?.createdByPrincipalId);
  for (const previous of getAllRuns()) {
    if (previous.id === incomingRunId || previous.slotId !== slotId) continue;
    const held = previous.agentContexts?.some((context) =>
      nativeWorkerBindingIsHeld(context.nativeSession),
    );
    const contextOwners = new Set(
      previous.agentContexts?.flatMap((context) =>
        nativeWorkerBindingIsHeld(context.nativeSession)
          ? [context.nativeSession!.ownerPrincipalId]
          : [],
      ) ?? [],
    );
    const previousOwner =
      previous.nativeOwnerPrincipalId ??
      (contextOwners.size === 1 ? [...contextOwners][0] : undefined);
    if (held && (!principalId || principalId !== previousOwner))
      throw new NativeSlotOwnershipError(
        'Native worker slot replacement requires its profile owner',
      );
  }
}

export interface NativeRetainedSource {
  runId: string;
  contextId: string;
}

export async function retireNativeWorkersForSlot(
  slotId: string,
  exceptRunId?: string,
  preserve?: NativeRetainedSource,
  options: { machineTransitionHeld?: boolean } = {},
): Promise<void> {
  assertNativeSlotReplacementOwner(slotId, exceptRunId);
  for (const run of getAllRuns()) {
    if (run.id === exceptRunId || run.slotId !== slotId) continue;
    for (const context of run.agentContexts ?? []) {
      if (run.id === preserve?.runId && context.id === preserve.contextId) continue;
      if (nativeWorkerBindingIsHeld(context.nativeSession))
        try {
          await cancelNativeWorkerContext(run.id, context, options);
        } catch (error) {
          throw new NativeWorkerOperationUncertainError(
            'handoff',
            'The previous native worker has not confirmed stop; the slot remains held.',
            error,
          );
        }
    }
  }
}

export async function dispatchNativeWorker(input: {
  runId: string;
  vars: Awaited<ReturnType<typeof loadSlotVars>>;
  role: AgentRole;
  resultSchema?: import('@farmslot/protocol').NativeResultSchema;
  contextId?: string;
  allowOperatorWait?: boolean;
  /** What this step has left for a restarting host. Defaults to the host wait ceiling. */
  hostWaitBudgetMs?: number;
  initialPrompt?: string;
  retainedFrom?: NativeRetainedSource;
  taskFile: string;
  signalFile: string;
  taskId: string;
  runner: string;
  model: string;
  effort?: string;
  safetyTier: SafetyTier;
  domain?: string;
  project: RawProjectJson;
  projectVars?: ProjectVars;
  accountLabel?: string;
  beforeInput: () => Promise<void>;
  beforeFreshLaunch?: () => Promise<void>;
  assertCurrent?: () => void;
  emit: (event: string, payload: unknown) => void;
}): Promise<{ dispatched: boolean }> {
  const vars = { ...input.vars, remoteRepo: await slotRealpath(input.vars, input.vars.remoteRepo) };
  const runGeneration = getRun(input.runId)?.engineState?.generation ?? 0;
  const checkRun = () => {
    input.assertCurrent?.();
    if ((getRun(input.runId)?.engineState?.generation ?? 0) !== runGeneration)
      throw new Error('Native worker dispatch generation changed');
    return runnable(
      input.runId,
      vars.slotId,
      input.allowOperatorWait === true && input.role === 'review',
      input.role === 'review',
    );
  };
  const run = checkRun();
  const contextId = input.contextId ?? contextIdFor(input.role);
  if (
    run.transport !== 'native' &&
    (input.role !== 'review' ||
      run.agentContexts?.some((context) => context.id === contextId && context.role !== 'review'))
  )
    throw new Error('Native reviewer launch must not replace a producing worker context');
  const ownerPrincipalId = run.nativeOwnerPrincipalId ?? nativeReviewerOwner(run, vars);
  const node = isLocal(vars.host, vars.machine) ? 'local' : vars.machine;
  const existingBinding = run.agentContexts?.find(
    (context) => context.id === contextId,
  )?.nativeSession;
  let retained: AgentContext | undefined;
  if (input.retainedFrom && !existingBinding) {
    const sourceRun = ownedRun(input.retainedFrom.runId);
    retained = sourceRun.agentContexts?.find(
      (context) => context.id === input.retainedFrom!.contextId,
    );
    const source = retained?.nativeSession;
    if (
      sourceRun.slotId !== vars.slotId ||
      source?.ownerPrincipalId !== ownerPrincipalId ||
      source?.resultSchema !== input.resultSchema ||
      !source?.generation ||
      (source.closedAt && !retained?.runnerSessionId) ||
      source.releasedAt ||
      source.recovery ||
      !executionNodeMatchesSlot(vars, source.executionNodeId) ||
      retained?.runner !== input.runner ||
      retained.model !== input.model ||
      retained.taskFile === input.taskFile
    )
      throw new NativeWorkerOperationUncertainError(
        'handoff',
        'Retained worker does not match the requested task, slot, owner or model.',
        undefined,
      );
  }
  const source = retained?.nativeSession;
  const requestedProfile = nativeWorkerProfileForRunner(run, input.runner);
  if (source && requestedProfile && !sameNativeProfileReference(source.profile, requestedProfile))
    throw new Error('Retained worker belongs to another native configuration profile');
  const selectedProfile =
    source?.profile ?? existingBinding?.profile ?? nativeWorkerProfileForRunner(run, input.runner);
  if (selectedProfile && !existingBinding) {
    await inspectNativeWorkerProfile(ownerPrincipalId, selectedProfile);
    checkRun();
  }
  const proposed: NativeWorkerSessionBinding = source
    ? {
        ...source,
        leaseId: randomUUID(),
        commandId: randomUUID(),
        handoffFrom: { ...input.retainedFrom!, leaseId: source.leaseId },
        handoffCompletedAt: undefined,
        closedAt: undefined,
        acceptedAt: undefined,
        recovery: undefined,
        launchRequestedAt: new Date().toISOString(),
      }
    : {
        sessionId: randomUUID(),
        leaseId: randomUUID(),
        commandId: randomUUID(),
        ownerPrincipalId,
        resultSchema: input.resultSchema,
        executionNodeId: node,
        ...(selectedProfile ? { profile: selectedProfile } : {}),
      };
  // The host has never received a reservation this call created, until ENSURE is sent.
  let reservedNow = false;
  const context = await upsertAgentContext(
    run.id,
    input.role,
    { id: contextId },
    {
      resolvePatch: (existing) => {
        checkRun();
        reservedNow = !existing?.nativeSession;
        if (existing?.nativeSession) {
          if (
            existing.taskFile !== input.taskFile ||
            existing.runner !== input.runner ||
            existing.model !== input.model
          )
            throw new Error('Native worker task/configuration changed; use an explicit handoff');
          return {};
        }
        if (existing?.target) throw new Error('Retire the previous transport before native launch');
        return {
          status: 'launching',
          executionLocation: { machine: vars.machine, checkoutPath: vars.remoteRepo },
          taskFile: input.taskFile,
          signalFile: input.signalFile,
          runner: input.runner,
          model: input.model,
          target: null,
          nativeSession: proposed,
          ...(retained?.runnerSessionId
            ? { runnerSessionId: retained.runnerSessionId, runnerSessionPath: null }
            : {}),
        };
      },
    },
  );
  if (!context?.nativeSession) throw new Error('Native worker reservation was not recorded');
  let binding = context.nativeSession;
  if (binding.closedAt || binding.releasedAt)
    throw new Error('Native worker task lease is closed; use explicit recovery');
  if (
    binding.ownerPrincipalId !== ownerPrincipalId ||
    !executionNodeMatchesSlot(vars, binding.executionNodeId)
  )
    throw new Error('Native worker reservation belongs to another execution context');
  await persistRunNow(ownedRun(run.id), 'native worker reservation');

  let assertPreflightCurrent: () => Promise<void> = async () => {};
  // A pool or project rewrite during preflight refuses with WorkerLaunchInputsChangedError. Before
  // ENSURE, a reservation the host never received (created by this call, or absent from the host's
  // session list) forgets the launch it was prepared for, so the engine's one retry records the new
  // inputs instead of refusing a stale launch digest. A reservation the host may hold is kept as is.
  let hostLacksReservation = false;
  let ensureSent = false;
  const refuseUnsentLaunch = async (error: unknown): Promise<void> => {
    const { WorkerLaunchInputsChangedError } =
      await import('../../run-engine/worker-launch-preflight.js');
    if (
      !(error instanceof WorkerLaunchInputsChangedError) ||
      ensureSent ||
      !(reservedNow || hostLacksReservation)
    )
      return;
    const { forgetUnsentNativeLaunch } = await import('./worker-unsent-reservation.js');
    await forgetUnsentNativeLaunch({
      runId: run.id,
      role: input.role,
      contextId,
      binding,
      checkRun,
    });
    throw error;
  };
  const admission = async () => {
    await input.beforeInput();
    await assertPreflightCurrent();
    const slot = await readSlotRow(vars.slotId);
    if (slot?.current_run_id !== run.id || slot.phase === 'releasing')
      throw new Error('Native worker slot ownership changed');
    const live = checkRun().agentContexts?.find((item) => item.id === contextId)?.nativeSession;
    if (
      !live ||
      live.sessionId !== binding.sessionId ||
      live.leaseId !== binding.leaseId ||
      (binding.generation && live.generation !== binding.generation) ||
      live.closedAt ||
      live.releasedAt
    )
      throw new Error('Native worker task binding changed');
  };
  await admission();
  if (
    binding.accountLabel &&
    input.accountLabel !== undefined &&
    input.accountLabel !== binding.accountLabel
  )
    throw new Error('Native worker account changed; retire the existing task lease first');
  if (
    binding.launchDigest &&
    (binding.safetyTier !== input.safetyTier ||
      (input.effort !== undefined && input.effort !== 'auto' && input.effort !== binding.effort))
  )
    throw new Error('Native worker execution settings changed; explicit recovery is required');
  if (!binding.launchDigest && !binding.stateDirectory) {
    const state = (await routeNativeExecution(
      binding.ownerPrincipalId,
      NATIVE_WORKER_STATE,
      target(binding),
    )) as { stateDirectory: string };
    if (!path.posix.isAbsolute(state.stateDirectory))
      throw new Error('Native host returned an invalid worker state directory');
    await admission();
    const saved = await upsertAgentContext(
      run.id,
      input.role,
      { id: contextId },
      {
        resolvePatch: (latest) => {
          checkRun();
          if (
            latest?.nativeSession?.sessionId !== binding.sessionId ||
            latest.nativeSession.leaseId !== binding.leaseId ||
            latest.nativeSession.launchDigest
          )
            throw new Error('Native worker state reservation changed');
          if (
            latest.nativeSession.stateDirectory &&
            latest.nativeSession.stateDirectory !== state.stateDirectory
          )
            throw new Error('Native worker state directory changed');
          return {
            nativeSession: { ...latest.nativeSession, stateDirectory: state.stateDirectory },
          };
        },
      },
    );
    binding = saved!.nativeSession!;
    await persistRunNow(ownedRun(run.id), 'native worker state reservation');
  }
  const prepared = await prepareNativeWorkerLaunch({
    ...input,
    reviewValidationDepth: context.reviewValidationDepth,
    modelQuestions: modelQuestionsForRun(run),
    harnessProfileId: explicitPiHarnessProfileForRun(run, input.runner),
    vars,
    taskLibraries: runTaskLibraries(run),
    taskDir: path.posix.dirname(input.taskFile),
    leaseId: binding.leaseId,
    sessionId: binding.sessionId,
    prepareAccount: !binding.launchDigest,
    accountLabel: binding.accountLabel ?? input.accountLabel,
    profile: binding.profile,
    executionNodeId: binding.executionNodeId,
    stateDirectory: binding.stateDirectory,
    effort: binding.launchDigest ? (binding.effort ?? 'auto') : input.effort,
    recordAccount: async (accountLabel) => {
      const selected = await upsertAgentContext(
        run.id,
        input.role,
        { id: contextId },
        {
          resolvePatch: (latest) => {
            checkRun();
            if (
              latest?.nativeSession?.sessionId !== binding.sessionId ||
              latest.nativeSession.leaseId !== binding.leaseId
            )
              throw new Error('Native worker reservation changed during account selection');
            if (
              latest.nativeSession.accountLabel &&
              latest.nativeSession.accountLabel !== accountLabel
            )
              throw new Error('Native worker account selection changed');
            return { nativeSession: { ...latest.nativeSession, accountLabel } };
          },
        },
      );
      if (!selected?.nativeSession)
        throw new Error('Native worker account selection was not recorded');
      binding = selected.nativeSession;
      await persistRunNow(ownedRun(run.id), 'native worker account selection');
    },
  });
  if (
    !binding.profile &&
    !binding.launchDigest &&
    !source &&
    (input.role !== 'review' || input.runner === 'codex')
  ) {
    await assertNativeRunnerAuthReady({
      runner: input.runner,
      executionNodeId: binding.executionNodeId,
      executable: prepared.launch.executable,
      env: prepared.launch.environment.set,
      unsetEnv: prepared.launch.environment.unset,
      accountLabel: prepared.accountLabel,
    });
    await admission();
  }
  if (input.role !== 'review') {
    const { admitWorkerLaunch } = await import('../../run-engine/worker-launch-preflight.js');
    assertPreflightCurrent = await admitWorkerLaunch({
      runId: input.runId,
      vars,
      projectVars: input.projectVars,
      environment: prepared.launch.environment,
      record: (name, detail, outcome) => input.emit?.('dispatch.step', { name, detail, outcome }),
      assertCurrent: input.assertCurrent,
    });
  }
  const digest = nativeWorkerLaunchDigest(prepared.launch);
  let confirmedDigest: string | undefined;
  if (
    binding.launchDigest &&
    !nativeWorkerLaunchMatchesDigest(binding.launchDigest, prepared.launch)
  ) {
    // Reconcile a lost upgrade reply only from the same host owner, generation and task lease.
    if (!prepared.launch.reviewerEnvironmentKeys || binding.launchDigest.startsWith('reviewer-v1:'))
      throw new Error('Native worker launch configuration changed; explicit recovery is required');
    const observed = (await routeNativeExecution(
      binding.ownerPrincipalId,
      Methods.NATIVE_SESSION_READ,
      target(binding),
    )) as NativeSessionReadResult;
    const observedLease = observed.session.workerLeaseId;
    if (!observedLease || ![binding.leaseId, binding.handoffFrom?.leaseId].includes(observedLease))
      throw new Error('Native worker task lease changed');
    checkedSession(observed.session, { ...binding, leaseId: observedLease });
    if (observed.session.workerLaunchDigest !== digest)
      throw new Error('Native worker launch configuration changed; explicit recovery is required');
    confirmedDigest = digest;
  }
  const save = async (next: NativeWorkerSessionBinding, patch: Partial<AgentContext> = {}) => {
    const saved = await upsertAgentContext(
      run.id,
      input.role,
      { id: contextId },
      {
        resolvePatch: (latest) => {
          checkRun();
          if (
            latest?.nativeSession?.sessionId !== binding.sessionId ||
            latest.nativeSession.leaseId !== binding.leaseId ||
            latest.nativeSession.launchDigest !== binding.launchDigest
          )
            throw new Error('Native worker binding changed before persistence');
          if (
            latest.nativeSession.closedAt ||
            latest.nativeSession.releasedAt ||
            (latest.nativeSession.generation &&
              next.generation &&
              latest.nativeSession.generation !== next.generation) ||
            (latest.nativeSession.launchDigest &&
              next.launchDigest &&
              latest.nativeSession.launchDigest !== next.launchDigest &&
              !(next.launchDigest === digest && confirmedDigest === digest))
          )
            throw new Error('Native worker generation or launch configuration changed');
          return {
            ...patch,
            nativeSession: {
              ...latest.nativeSession,
              ...next,
              generation: next.generation ?? latest.nativeSession.generation,
            },
            target: null,
          };
        },
      },
    );
    if (!saved?.nativeSession) throw new Error('Native worker binding was not saved');
    binding = saved.nativeSession;
    await persistRunNow(ownedRun(run.id), 'native worker intent');
    return saved;
  };
  await save(
    {
      ...binding,
      launchDigest: confirmedDigest ?? binding.launchDigest ?? digest,
      accountLabel: prepared.accountLabel,
      effort: prepared.launch.effort,
      safetyTier: prepared.launch.safetyTier,
      launchRequestedAt: binding.launchRequestedAt ?? new Date().toISOString(),
    },
    prepared.launch.effort && context.effort == null ? { effort: prepared.launch.effort } : {},
  );
  try {
    await admission();
  } catch (error) {
    await refuseUnsentLaunch(error);
    throw error;
  }
  if (binding.handoffFrom && !binding.handoffCompletedAt) {
    try {
      const from = binding.handoffFrom;
      const sourceRun = getRun(from.runId);
      if (sourceRun) assertNativeRunOwner(sourceRun);
      const snapshot = (await routeNativeExecution(
        binding.ownerPrincipalId,
        Methods.NATIVE_SESSION_READ,
        target(binding),
      )) as NativeSessionReadResult;
      if (
        snapshot.session.cwd !== vars.remoteRepo ||
        snapshot.session.generation !== binding.generation ||
        ![from.leaseId, binding.leaseId].includes(snapshot.session.workerLeaseId ?? '')
      )
        throw new Error('Retained worker execution context changed');
      if (
        snapshot.session.workerLeaseId === from.leaseId &&
        ((snapshot.session.state !== 'idle' &&
          !(
            ['closed', 'failed'].includes(snapshot.session.state) && snapshot.session.processStopped
          )) ||
          snapshot.pendingRequests.length)
      )
        throw new Error(
          'Retained worker must be idle or confirmed stopped, with no pending requests',
        );
      if (sourceRun && sourceRun.id !== run.id && !isTerminalRunStatus(sourceRun.status)) {
        // Fence the prior engine before transfer. A failed/uncertain transfer leaves it
        // paused and the successor holds the slot until this same lease is reconciled.
        const { cancelRunEngine, bumpRunGeneration } =
          await import('../../run-engine/orchestrator.js');
        cancelRunEngine(sourceRun.id);
        bumpRunGeneration(sourceRun.id);
        updateRun(sourceRun.id, { status: 'paused' });
        await persistRunNow(ownedRun(sourceRun.id), 'native handoff source pause');
      }
      await admission();
      // The launch digest deliberately excludes this setting for journal compatibility. A live
      // process cannot change its tools during a lease transfer; close it so the handoff below
      // resumes the saved conversation with the successor's launch. Legacy hosts are unknown.
      if (
        !snapshot.session.processStopped &&
        snapshot.session.workerModelQuestions !==
          effectiveModelQuestions(prepared.launch.modelQuestions)
      ) {
        const closed = (await routeNativeExecution(binding.ownerPrincipalId, NATIVE_WORKER_CLOSE, {
          ...target(binding),
          generation: binding.generation,
          leaseId: snapshot.session.workerLeaseId,
        })) as { session: NativeSessionInfo };
        if (
          closed.session.id !== binding.sessionId ||
          closed.session.generation !== binding.generation ||
          closed.session.workerLeaseId !== snapshot.session.workerLeaseId ||
          !closed.session.processStopped
        )
          throw new Error('Retained worker stop is unconfirmed');
        await admission();
      }
      const transferred = (await routeNativeExecution(
        binding.ownerPrincipalId,
        NATIVE_WORKER_TRANSFER,
        {
          ...target(binding),
          generation: binding.generation,
          leaseId: from.leaseId,
          launch: prepared.launch,
        },
      )) as { session: NativeSessionInfo };
      checkedSession(transferred.session, binding);
      if (transferred.session.workerLaunchDigest === digest) confirmedDigest = digest;
      await finishNativeHandoffSource(run.id, binding, vars.slotId);
      await save({
        ...binding,
        launchDigest: confirmedDigest ?? binding.launchDigest,
        handoffCompletedAt: new Date().toISOString(),
      });
    } catch (error) {
      throw new NativeWorkerOperationUncertainError(
        'handoff',
        'Native task lease transfer is unconfirmed; retry reconciliation without replacing the session.',
        error,
      );
    }
  }
  if (binding.handoffFrom && !binding.acceptedAt) {
    try {
      const snapshot = (await routeNativeExecution(
        binding.ownerPrincipalId,
        Methods.NATIVE_SESSION_READ,
        target(binding),
      )) as NativeSessionReadResult;
      if (binding.recovery || snapshot.session.processStopped) {
        const { resumeNativeWorker } = await import('./worker-recovery.js');
        await resumeNativeWorker(run.id, {
          purpose: 'handoff',
          contextId,
          launch: prepared.launch,
          assertCurrent: () => {
            checkRun();
          },
        });
        const resumed = checkRun().agentContexts?.find(
          (candidate) => candidate.id === contextId,
        )?.nativeSession;
        if (
          !resumed ||
          resumed.sessionId !== binding.sessionId ||
          resumed.leaseId !== binding.leaseId
        )
          throw new Error('Saved worker handoff binding changed during recovery');
        binding = resumed;
      }
    } catch (error) {
      throw new NativeWorkerOperationUncertainError(
        'launch',
        'Saved worker handoff recovery is unconfirmed; reconcile the existing reservation before retrying.',
        error,
      );
    }
  }
  let info: NativeSessionInfo;
  // A host that never answered was never sent anything, and a node deploy or a
  // cleanup recovery takes the host away for seconds. Waiting for the next host and
  // sending ENSURE again is still one launch: ENSURE is idempotent on this
  // reservation, and the preflight below re-reads host state before it runs
  // anything. Only the first such failure earns the wait.
  let hostWaited = false;
  for (;;) {
    let readingHostState = false;
    try {
      // A durable reservation is not proof ENSURE reached the host. On an
      // unconfirmed attempt, inspect structured host state before any creation.
      if (input.beforeFreshLaunch && !binding.generation && !binding.handoffFrom) {
        readingHostState = true;
        const listed = (await routeNativeExecution(
          binding.ownerPrincipalId,
          Methods.NATIVE_SESSION_LIST,
          {
            executionNodeId: binding.executionNodeId,
          },
        )) as NativeSessionListResult;
        readingHostState = false;
        const retainedSession = listed.sessions.find((session) => session.id === binding.sessionId);
        hostLacksReservation = !retainedSession && !listed.unavailableExecutionNodes?.length;
        await admission();
        if (listed.unavailableExecutionNodes?.length)
          throw new Error('Native worker presence is unavailable; reconcile before launch');
        if (retainedSession) checkedSession(retainedSession, binding);
        else await input.beforeFreshLaunch();
        await admission();
      }
      ensureSent = true;
      const created = (await routeNativeExecution(binding.ownerPrincipalId, NATIVE_WORKER_ENSURE, {
        ...target(binding),
        ...nativeProfileSessionParams(binding.profile),
        runner: input.runner,
        model: input.model,
        resultSchema: binding.resultSchema,
        cwd: vars.remoteRepo,
        launch: prepared.launch,
      })) as { session: NativeSessionInfo };
      info = checkedSession(created.session, binding);
      break;
    } catch (error) {
      // A failed preflight LIST can be read again before ENSURE. Once past that
      // read, only a live start that never became ready proves nothing was sent:
      // ENSURE must not be replayed on NATIVE_SOURCE_UNAVAILABLE.
      const hostNotReady = readingHostState
        ? isNativeHostNotReadyError(error)
        : isNativeHostUnavailableError(error);
      if (!hostWaited && hostNotReady) {
        hostWaited = true;
        // Either the preflight failed or the live start sent nothing.
        ensureSent = false;
        try {
          await waitForNativeHostReady({
            owner: binding.ownerPrincipalId,
            executionNodeId: binding.executionNodeId,
            ...(input.hostWaitBudgetMs === undefined ? {} : { budgetMs: input.hostWaitBudgetMs }),
            assertCurrent: admission,
          });
          continue;
        } catch (waited) {
          await refuseUnsentLaunch(waited);
          throw new NativeWorkerOperationUncertainError(
            'launch',
            `Native worker launch is unconfirmed: ${(waited as Error).message}`,
            waited,
          );
        }
      }
      await refuseUnsentLaunch(error);
      const authError = classifyRunnerAuthRequiredError({
        error,
        runner: input.runner,
        node: binding.executionNodeId,
        profileId: binding.profile?.profileId,
        accountLabel: binding.accountLabel,
      });
      if (authError) throw authError;
      throw new NativeWorkerOperationUncertainError(
        'launch',
        `Native worker launch is unconfirmed: ${(error as Error).message}`,
        error,
      );
    }
  }
  if (info.state === 'closed' || info.state === 'failed') {
    if (info.processStopped || !info.processPid) {
      const authError = classifyRunnerAuthRequiredError({
        errorCode: info.errorCode,
        errorUserAction: info.errorUserAction,
        runner: input.runner,
        node: binding.executionNodeId,
        profileId: binding.profile?.profileId,
        accountLabel: binding.accountLabel,
        detail: info.error,
      });
      if (authError) throw authError;
    }
    throw new NativeWorkerOperationUncertainError(
      'launch',
      'Native worker reservation is terminal. Explicit recovery is required.',
      undefined,
    );
  }
  if (info.workerLaunchDigest === digest) confirmedDigest = digest;
  await save(
    {
      ...binding,
      generation: info.generation,
      launchDigest: confirmedDigest ?? binding.launchDigest,
    },
    {
      runnerSessionId: info.nativeSessionId,
      runnerSessionPath: info.nativeSessionPath ?? null,
      reasoningReceipt: undefined,
    },
  );
  if (!binding.acceptedAt) {
    try {
      const existing = (await routeNativeExecution(
        binding.ownerPrincipalId,
        Methods.NATIVE_SESSION_READ,
        target(binding),
      )) as NativeSessionReadResult;
      checkedSession(existing.session, binding);
      let receipt: NativeSessionSendResult | undefined = existing.commands.find(
        (command) => command.commandId === binding.commandId,
      );
      if (!receipt) {
        const { resolveWorkerDispatchPrompt } = await import('../worker-prompt.js');
        const taskPrompt =
          input.initialPrompt ??
          (await resolveWorkerDispatchPrompt(vars.projectName, {
            taskFile: input.taskFile,
            taskDir: path.posix.dirname(input.taskFile),
          }));
        const prompt =
          input.initialPrompt ??
          `First run ${shellQuote(path.posix.join(path.posix.dirname(input.taskFile), 'mark'))} start to begin this task's signal attempt.\n\n${taskPrompt}`;
        await save(binding, {
          promptDeliveryStartedAt: context.promptDeliveryStartedAt ?? new Date().toISOString(),
        });
        await admission();
        receipt = (await routeNativeExecution(binding.ownerPrincipalId, NATIVE_WORKER_SEND, {
          ...target(binding),
          generation: binding.generation,
          leaseId: binding.leaseId,
          commandId: binding.commandId,
          text: prompt,
        })) as NativeSessionSendResult;
      }
      if (receipt.commandId !== binding.commandId)
        throw new Error('Native worker returned another command receipt');
      const deadline = Date.now() + RUNNER_LAUNCH_READY_TIMEOUT_MS;
      while (!receipt.accepted) {
        if (receipt.state === 'failed' || Date.now() >= deadline)
          throw new Error('Native worker prompt acceptance is unconfirmed');
        await new Promise((resolve) => setTimeout(resolve, 150));
        const snapshot = (await routeNativeExecution(
          binding.ownerPrincipalId,
          Methods.NATIVE_SESSION_READ,
          target(binding),
        )) as NativeSessionReadResult;
        checkedSession(snapshot.session, binding);
        const command = snapshot.commands.find((item) => item.commandId === binding.commandId);
        if (command) receipt = command;
        if (['closed', 'failed'].includes(snapshot.session.state) && !receipt.accepted) {
          if (snapshot.session.processStopped || !snapshot.session.processPid) {
            const authError = classifyRunnerAuthRequiredError({
              errorCode: snapshot.session.errorCode,
              errorUserAction: snapshot.session.errorUserAction,
              runner: input.runner,
              node: binding.executionNodeId,
              profileId: binding.profile?.profileId,
              accountLabel: binding.accountLabel,
              detail: snapshot.session.error,
            });
            if (authError) throw authError;
          }
          throw new Error('Native worker stopped before accepting its task');
        }
      }
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error as { code?: unknown }).code === 'RUNNER_AUTH_REQUIRED'
      ) {
        throw error;
      }
      throw new NativeWorkerOperationUncertainError(
        'delivery',
        `Native worker task acceptance is unconfirmed: ${(error as Error).message}`,
        error,
      );
    }
  }
  await admission();
  const working = await save(
    { ...binding, acceptedAt: binding.acceptedAt ?? new Date().toISOString() },
    { status: 'working' },
  );
  clearSettledWorkerError(run.id);
  if (input.role === primaryRoleForFlow(run.flowType)) {
    const latest = checkRun();
    updateRun(run.id, {
      effort: prepared.launch.effort,
      metrics: {
        ...latest.metrics,
        runner: input.runner,
        model: input.model,
        runnerSessionId: info.nativeSessionId,
        runnerSessionPath: null,
        ...(prepared.accountLabel ? { providerAccountLabel: prepared.accountLabel } : {}),
      },
    });
    await persistRunNow(ownedRun(run.id), 'native worker accepted');
  }
  await withRunTransition(run.id, async () => {
    await admission();
    const applied = await updateSlotStatusIf(
      vars.slotId,
      (slot) => {
        checkRun();
        const current = getRun(run.id)?.agentContexts?.find(
          (item) => item.id === contextId,
        )?.nativeSession;
        return (
          slot.current_run_id === run.id &&
          slot.phase !== 'releasing' &&
          current?.leaseId === binding.leaseId &&
          current.generation === binding.generation &&
          !current.closedAt &&
          !current.releasedAt
        );
      },
      { lifecycle: 'busy', phase: 'working', agent: 'working' },
    );
    if (!applied) throw new Error('Native worker slot ownership changed during settlement');
    await watchContext(vars.slotId, working, { assertCurrent: admission });
    await admission();
    input.emit('dispatch.done', {
      slotId: vars.slotId,
      taskId: input.taskId,
      runner: input.runner,
      model: input.model,
    });
  });
  return { dispatched: true };
}
