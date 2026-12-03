import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import {
  NATIVE_WORKER_COMPACT,
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_READ,
  NATIVE_WORKER_RESUME,
  NATIVE_WORKER_SEND,
  NATIVE_WORKER_STATE,
  type NativeWorkerCancelResult,
  type NativeWorkerLaunch,
} from '@farmslot/agent-runtime/native';
import { nativeRunnerDefinitions } from '@farmslot/agent-runtime/native/registry';
import {
  nativeWorkerLaunchDigest,
  nativeWorkerLaunchMatchesDigest,
  validateNativeWorkerFilesystemPolicy,
} from '@farmslot/agent-runtime/native/worker-launch';
import {
  type AgentContext,
  isPiFarmslotHarnessProfileId,
  isRecord,
  isTerminalRunStatus,
  nativeProfileSessionParams,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeWorkerSessionBinding,
  type Run,
} from '@farmslot/protocol';
import { currentProjectSources, sourceWorkerEnvironment } from '@farmslot/slot-config';

import { upsertAgentContext } from '../../agents/contexts.js';
import { loadMachinePool, type RawProjectJson } from '../../core/config.js';
import { resolveProjectCommandEnv } from '../../core/project-env.js';
import { isNodeTransportUnavailableError } from '../../fleet/node-rpc.js';
import {
  prepareReviewCompaction,
  type ReviewCompactionPreparation,
  unsupportedCompaction,
} from '../../review-workspaces/compaction.js';
import {
  reviewWorkspaceCommandEnvOptions,
  reviewWorkspaceReadOnlyRoots,
  reviewWorkspaceWritableRoots,
} from '../../review-workspaces/skills.js';
import { getRun, persistRunNow, updateRun } from '../../runs/store.js';
import { assertNativeRunOwner } from '../../security/native-worker-owner.js';
import {
  explicitPiHarnessProfileForRun,
  machineRunnerPath,
  modelQuestionsForRun,
  resolveRunnerEffort,
  taskRecipeTrustEnvironment,
} from '../launch-command.js';
import { reviewerLaunchEnvironmentKeys, runnerSupportsEffort } from '../registry.js';

import { classifyRunnerAuthRequiredError } from './auth-preflight.js';
import { validateNativeRunner } from './manager.js';
import { routeNativeExecution } from './node.js';
import { assertNativeWorkerSnapshot } from './worker-control.js';
import { NativeWorkerOperationUncertainError } from './worker-error.js';
import { inspectNativeWorkerProfile } from './worker-profile.js';

const CONTEXT_ID = 'review';

/** Retry only a lost transport, keeping the same session, lease and command identities. */
export async function observeReviewWorkspaceTransport<T>(
  operation: () => Promise<T>,
  assertCurrent: () => void,
  deadline: number,
  kind: NativeWorkerOperationUncertainError['operation'],
): Promise<T> {
  for (;;) {
    assertCurrent();
    try {
      return await operation();
    } catch (error) {
      if (!isNodeTransportUnavailableError(error)) throw error;
      assertCurrent();
      if (Date.now() >= deadline)
        throw new NativeWorkerOperationUncertainError(
          kind,
          'Native reviewer observation is unavailable; its owned reservation is retained for reconciliation.',
          error,
        );
      await delay(Math.min(1000, deadline - Date.now()));
    }
  }
}

export function runnerSupportsReadonlyReviewWorkspace(runner: string): boolean {
  return nativeRunnerDefinitions[runner]?.supportsReadOnlyWorkspace === true;
}

/** Why the runner cannot review in a terminal (tmux) workspace, or undefined when it can. */
export function runnerTerminalReviewRefusal(runner: string): string | undefined {
  return nativeRunnerDefinitions[runner]?.terminalReviewRefusal;
}

export function assertReviewWorkspaceRun(run: Run | null | undefined): asserts run is Run & {
  reviewWorkspace: NonNullable<Run['reviewWorkspace']>;
  nativeOwnerPrincipalId: string;
} {
  if (
    !run ||
    run.flowType !== 'review-pr' ||
    run.slotId !== null ||
    !['native', 'tmux'].includes(run.transport ?? '') ||
    !run.reviewWorkspace ||
    !run.nativeOwnerPrincipalId
  )
    throw new Error('Static native review requires an owned workspace run without a slot');
  const workspace = run.reviewWorkspace;
  if (run.reviewWorkspaceTarget?.machine !== workspace.machine)
    throw new Error('Static review workspace placement changed');
  validateNativeWorkerFilesystemPolicy({
    readOnlyRoots: reviewWorkspaceReadOnlyRoots(workspace),
    writableRoots: reviewWorkspaceWritableRoots({ domain: run.domain, reviewWorkspace: workspace }),
  });
  if (
    run.nativeProfile &&
    (run.nativeProfile.executionNodeId !== workspace.executionNodeId ||
      run.nativeProfile.runner !== run.metrics.runner)
  )
    throw new Error('Static review native profile belongs to another runner or node');
}

function ownedRun(runId: string) {
  const run = getRun(runId);
  assertReviewWorkspaceRun(run);
  assertNativeRunOwner(run);
  return run;
}

function contextFor(run: Run) {
  return run.agentContexts?.find((context) => context.id === CONTEXT_ID);
}

function executionFence(run: Run, allowTerminal = false): () => void {
  const generation = run.engineState?.generation ?? 0;
  const workspace = JSON.stringify(run.reviewWorkspace);
  return () => {
    const current = ownedRun(run.id);
    if (
      (current.engineState?.generation ?? 0) !== generation ||
      JSON.stringify(current.reviewWorkspace) !== workspace ||
      (!allowTerminal &&
        (current.reviewWorkspace.cleanedAt ||
          isTerminalRunStatus(current.status) ||
          ['paused', 'blocked'].includes(current.status)))
    )
      throw new Error('Static review workspace is no longer admitted for input');
  };
}

function currentBinding(run: Run): NativeWorkerSessionBinding {
  const binding = contextFor(run)?.nativeSession;
  if (
    !binding ||
    binding.releasedAt ||
    binding.ownerPrincipalId !== run.nativeOwnerPrincipalId ||
    binding.executionNodeId !== run.reviewWorkspace?.executionNodeId
  )
    throw new Error('Static review no longer owns its native worker binding');
  return binding;
}

function target(binding: NativeWorkerSessionBinding) {
  return {
    sessionId: binding.sessionId,
    executionNodeId: binding.executionNodeId,
    leaseId: binding.leaseId,
  };
}

async function saveContext(
  runId: string,
  patch: Partial<AgentContext>,
  expected?: NativeWorkerSessionBinding,
  assertCurrent = executionFence(ownedRun(runId)),
) {
  const saved = await upsertAgentContext(
    runId,
    'review',
    { id: CONTEXT_ID },
    {
      resolvePatch: (existing) => {
        assertCurrent();
        if (
          expected &&
          (existing?.nativeSession?.sessionId !== expected.sessionId ||
            existing.nativeSession.leaseId !== expected.leaseId ||
            existing.nativeSession.generation !== expected.generation ||
            existing.nativeSession.closedAt !== expected.closedAt ||
            existing.nativeSession.launchDigest !== expected.launchDigest ||
            existing.nativeSession.releasedAt)
        )
          throw new Error('Static review worker changed before persistence');
        if (!expected && existing?.nativeSession)
          throw new Error('Static review already reserved its worker');
        return patch;
      },
    },
  );
  if (!saved) throw new Error('Static review context could not be persisted');
  await persistRunNow(ownedRun(runId), 'static review native worker');
  return saved;
}

export async function launchReviewWorkspaceWorker(input: {
  runId: string;
  project: RawProjectJson;
  domain?: string;
  machineEnv?: Record<string, string>;
  executable?: string;
  prompt: string;
  /** Explicit operator continuation, never a new review/session admission. */
  resumeCommandId?: string;
  compaction?: ReviewCompactionPreparation;
  deadline: number;
  assertCurrent: () => void | Promise<void>;
}): Promise<NativeSessionReadResult> {
  const original = ownedRun(input.runId);
  if (original.transport !== 'native') throw new Error('Native reviewer requires native transport');
  const workspace = structuredClone(original.reviewWorkspace);
  const assertCurrent = executionFence(original);
  const check = async () => {
    await observeReviewWorkspaceTransport(
      async () => input.assertCurrent(),
      assertCurrent,
      input.deadline,
      'launch',
    );
    assertCurrent();
    return ownedRun(input.runId);
  };
  const run = await check();
  const route = (owner: string, method: string, params: Record<string, unknown>) =>
    observeReviewWorkspaceTransport(
      () => routeNativeExecution(owner, method, params),
      assertCurrent,
      input.deadline,
      method === NATIVE_WORKER_SEND ? 'delivery' : 'launch',
    );
  const runner = run.metrics.runner;
  const model = run.metrics.model;
  if (!runner || !model || !runnerSupportsReadonlyReviewWorkspace(runner))
    throw new Error('Selected runner cannot enforce read-only source review');
  validateNativeRunner(runner, model);
  const existingContext = contextFor(ownedRun(run.id));
  const initialEffort = existingContext?.nativeSession
    ? (existingContext.nativeSession.effort ?? existingContext.effort ?? undefined)
    : resolveRunnerEffort(runner, run.effort, model, workspace.machine, 'native');
  if (!runnerSupportsEffort(runner, model, initialEffort))
    throw new Error('Selected static review runner/model does not support this effort');
  if (run.nativeProfile)
    await observeReviewWorkspaceTransport(
      () => inspectNativeWorkerProfile(run.nativeOwnerPrincipalId, run.nativeProfile!),
      assertCurrent,
      input.deadline,
      'launch',
    );
  await check();
  let context = contextFor(ownedRun(run.id));
  if (input.resumeCommandId && !context?.nativeSession)
    throw new Error('Static review continuation requires its original native session');
  // Reuse the bound session's saved effort on retry/resume so a later catalog refresh
  // cannot change the launch digest and block recovery. Only compute defaults for new sessions.
  const effort = context?.nativeSession
    ? (context.nativeSession.effort ?? context.effort ?? undefined)
    : initialEffort;
  if (!runnerSupportsEffort(runner, model, effort))
    throw new Error('Selected static review runner/model does not support this effort');
  if (!context?.nativeSession) {
    context = await saveContext(
      run.id,
      {
        status: 'launching',
        reviewId: randomUUID(),
        runner,
        model,
        effort,
        taskFile: path.posix.join(workspace.taskPath, 'TASK.md'),
        signalFile: path.posix.join(workspace.taskPath, 'SIGNAL.json'),
        artifactScope: workspace.artifactPath,
        nativeCommandText: input.prompt,
        nativeSession: {
          sessionId: randomUUID(),
          leaseId: randomUUID(),
          commandId: randomUUID(),
          executionNodeId: workspace.executionNodeId,
          ownerPrincipalId: run.nativeOwnerPrincipalId,
          profile: run.nativeProfile,
          safetyTier: 'sandboxed',
          effort,
        },
      },
      undefined,
      assertCurrent,
    );
  }
  await check();
  let binding = structuredClone(currentBinding(ownedRun(run.id)));
  if (
    (!input.resumeCommandId &&
      (binding.closedAt || binding.recovery || context.nativeCommandText !== input.prompt)) ||
    (input.resumeCommandId &&
      binding.recovery &&
      binding.recovery.commandId !== input.resumeCommandId)
  )
    throw new Error('Static review requires explicit recovery or its original materialized prompt');
  if (!binding.stateDirectory) {
    const state = (await route(binding.ownerPrincipalId, NATIVE_WORKER_STATE, target(binding))) as {
      stateDirectory: string;
    };
    await check();
    validateNativeWorkerFilesystemPolicy({
      readOnlyRoots: reviewWorkspaceReadOnlyRoots(workspace),
      writableRoots: [state.stateDirectory],
    });
    context = await saveContext(
      run.id,
      { nativeSession: { ...binding, stateDirectory: state.stateDirectory } },
      binding,
      assertCurrent,
    );
    binding = structuredClone(context.nativeSession!);
  }
  const environmentOptions = reviewWorkspaceCommandEnvOptions(workspace, input.domain);
  const supportSettings = environmentOptions.overrides;
  const environment = resolveProjectCommandEnv(input.project, environmentOptions);
  environment.set = { ...environment.set, ...input.machineEnv };
  const sources = currentProjectSources();
  if (sources) environment.set = { ...environment.set, ...sourceWorkerEnvironment(sources) };
  environment.unset = environment.unset.filter(
    (name) => !Object.hasOwn(input.machineEnv ?? {}, name),
  );
  const trust = taskRecipeTrustEnvironment(false);
  for (const name of trust.unset) delete environment.set[name];
  environment.set = { ...environment.set, ...trust.set };
  environment.unset = [...new Set([...environment.unset, ...trust.unset])];
  if (workspace.support) {
    const support = workspace.support;
    const settings = supportSettings!;
    // The task names the frozen runtime by its absolute path. Do not replace the
    // execution node's PATH with the gateway host's environment.
    delete environment.set.NODE_OPTIONS;
    delete environment.set.NODE_PATH;
    environment.set = { ...environment.set, ...settings, GIT_CEILING_DIRECTORIES: support.path };
    environment.unset = [
      ...new Set([
        ...environment.unset.filter(
          (name) => !Object.hasOwn(settings, name) && name !== 'GIT_CEILING_DIRECTORIES',
        ),
        'NODE_OPTIONS',
        'NODE_PATH',
      ]),
    ];
  }
  if (workspace.reviewTask) {
    environment.set.FARMSLOT_SIGNAL_ATTEMPT_ID = workspace.reviewTask.attemptId;
    environment.unset = environment.unset.filter((name) => name !== 'FARMSLOT_SIGNAL_ATTEMPT_ID');
  }
  // As for a dispatched worker, only the machine's configured path overrides the adapter's executable.
  const executable =
    input.executable ?? machineRunnerPath(runner, await loadMachinePool(workspace.machine));
  const modelQuestions = modelQuestionsForRun(run);
  const explicitPiHarnessProfileId = explicitPiHarnessProfileForRun(run, runner);
  if (isPiFarmslotHarnessProfileId(explicitPiHarnessProfileId)) {
    environment.set.FARMSLOT_TASK_DIR = workspace.taskPath;
    environment.unset = environment.unset.filter((name) => name !== 'FARMSLOT_TASK_DIR');
  }
  const launch: NativeWorkerLaunch = {
    leaseId: binding.leaseId,
    ...(executable ? { executable } : {}),
    environment,
    reviewerEnvironmentKeys: reviewerLaunchEnvironmentKeys(runner, model, environment.set),
    safetyTier: 'sandboxed',
    ...(modelQuestions ? { modelQuestions } : {}),
    ...(explicitPiHarnessProfileId ? { harnessProfileId: explicitPiHarnessProfileId } : {}),
    effort,
    filesystemPolicy: {
      readOnlyRoots: reviewWorkspaceReadOnlyRoots(workspace),
      writableRoots: reviewWorkspaceWritableRoots(run),
    },
  };
  const digest = nativeWorkerLaunchDigest(launch);
  let confirmedDigest: string | undefined;
  if (binding.launchDigest && !nativeWorkerLaunchMatchesDigest(binding.launchDigest, launch)) {
    if (!launch.reviewerEnvironmentKeys || binding.launchDigest.startsWith('reviewer-v1:'))
      throw new Error('Static review launch configuration changed during retry');
    const observed = (await route(
      binding.ownerPrincipalId,
      NATIVE_WORKER_READ,
      target(binding),
    )) as NativeSessionReadResult;
    assertNativeWorkerSnapshot(binding, observed);
    if (observed.session.workerLaunchDigest !== digest)
      throw new Error('Static review launch configuration changed during retry');
    confirmedDigest = digest;
  }
  context = await saveContext(
    run.id,
    {
      nativeSession: {
        ...binding,
        launchDigest: confirmedDigest ?? binding.launchDigest ?? digest,
        launchRequestedAt: binding.launchRequestedAt ?? new Date().toISOString(),
      },
    },
    binding,
    assertCurrent,
  );
  binding = structuredClone(context.nativeSession!);
  await check();
  let resumeSessionId: string | undefined;
  let continueLive: NativeSessionInfo | undefined;
  if (input.resumeCommandId) {
    const saved = (await route(
      binding.ownerPrincipalId,
      NATIVE_WORKER_READ,
      target(binding),
    )) as NativeSessionReadResult;
    resumeSessionId = context.runnerSessionId ?? saved.session.nativeSessionId;
    if (!resumeSessionId || !binding.generation)
      throw new Error('The exact retained native conversation is unavailable');
    if (!binding.recovery) {
      assertNativeWorkerSnapshot(binding, saved);
      if (!saved.session.processStopped) continueLive = saved.session;
      else {
        context = await saveContext(
          run.id,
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
          assertCurrent,
        );
        binding = structuredClone(context.nativeSession!);
      }
    }
  }
  let created: { session: NativeSessionInfo };
  try {
    created =
      continueLive && continueLive.workerLaunchDigest === digest
        ? { session: continueLive }
        : ((await route(
            binding.ownerPrincipalId,
            input.resumeCommandId && !continueLive ? NATIVE_WORKER_RESUME : NATIVE_WORKER_ENSURE,
            {
              ...target(binding),
              ...nativeProfileSessionParams(binding.profile),
              runner,
              model,
              cwd: workspace.checkoutPath,
              launch,
              ...(input.resumeCommandId && !continueLive
                ? {
                    generation: binding.recovery?.fromGeneration ?? binding.generation,
                    commandId: input.resumeCommandId,
                    resumeSessionId,
                  }
                : {}),
            },
          )) as { session: NativeSessionInfo });
  } catch (error) {
    const authError = classifyRunnerAuthRequiredError({
      error,
      runner,
      node: binding.executionNodeId,
      profileId: binding.profile?.profileId,
    });
    if (authError) throw authError;
    throw error;
  }
  assertNativeWorkerSnapshot({ ...binding, generation: created.session.generation }, {
    session: created.session,
  } as NativeSessionReadResult);
  if (
    !input.resumeCommandId &&
    binding.generation &&
    binding.generation !== created.session.generation
  )
    throw new Error('Static review worker generation changed during creation');
  if (['closed', 'failed'].includes(created.session.state)) {
    if (created.session.processStopped || !created.session.processPid) {
      const authError = classifyRunnerAuthRequiredError({
        errorCode: created.session.errorCode,
        errorUserAction: created.session.errorUserAction,
        runner,
        node: binding.executionNodeId,
        profileId: binding.profile?.profileId,
        detail: created.session.error,
      });
      if (authError) throw authError;
    }
    throw new Error(
      `Static review native ${runner} session on ${binding.executionNodeId} ${created.session.state}: ${created.session.error || created.session.recovery || 'No startup diagnostic was reported'}`,
    );
  }
  if (created.session.cwd !== workspace.checkoutPath)
    throw new Error(
      `Static review workspace mismatch: session uses ${JSON.stringify(created.session.cwd)}, expected ${JSON.stringify(workspace.checkoutPath)}`,
    );
  if (input.resumeCommandId && created.session.nativeSessionId !== resumeSessionId)
    throw new Error('Static review continuation changed its retained conversation');
  context = await saveContext(
    run.id,
    {
      runnerSessionId: created.session.nativeSessionId,
      nativeSession: {
        ...binding,
        generation: created.session.generation,
        launchDigest: created.session.workerLaunchDigest === digest ? digest : binding.launchDigest,
        ...(input.resumeCommandId
          ? {
              commandId: input.resumeCommandId,
              acceptedAt: undefined,
              closedAt: undefined,
              recovery: undefined,
            }
          : {}),
      },
    },
    binding,
    assertCurrent,
  );
  binding = structuredClone(context.nativeSession!);
  await check();
  const snapshot = await readReviewWorkspaceWorker(run.id, { deadline: input.deadline });
  const receipt = snapshot.commands.find((command) => command.commandId === binding.commandId);
  await prepareReviewCompaction({
    runId: run.id,
    preparation: input.compaction,
    providerSessionId: snapshot.session.nativeSessionId ?? '',
    unfinishedRecovery: Boolean(input.resumeCommandId || receipt),
    assertCurrent: async () => {
      await check();
    },
    execute: async (request) => {
      if (!snapshot.session.capabilities.contextCompaction)
        return unsupportedCompaction(
          request,
          'Runner adapter has no structured compaction capability',
        );
      const state = await route(binding.ownerPrincipalId, NATIVE_WORKER_STATE, target(binding));
      if (!isRecord(state) || state.supportsContextCompaction !== true)
        return unsupportedCompaction(
          request,
          'Execution node has no structured compaction capability',
        );
      await check();
      // Maintenance is sent once; uncertain replies are reconciled through the saved record.
      return routeNativeExecution(binding.ownerPrincipalId, NATIVE_WORKER_COMPACT, {
        ...target(binding),
        compaction: request,
      });
    },
    reconcile: async (operationId) =>
      (
        await readReviewWorkspaceWorker(run.id, { deadline: input.deadline })
      ).session.contextCompactions?.find((row) => row.operationId === operationId),
  });
  if (!receipt) {
    await check();
    await route(binding.ownerPrincipalId, NATIVE_WORKER_SEND, {
      ...target(binding),
      generation: binding.generation,
      commandId: binding.commandId,
      text: input.prompt,
    });
  }
  return readReviewWorkspaceWorker(run.id, { deadline: input.deadline });
}

export async function readReviewWorkspaceWorker(
  runId: string,
  options: { after?: number; limit?: number; deadline?: number; allowGate?: boolean } = {},
): Promise<NativeSessionReadResult> {
  const original = ownedRun(runId);
  const assertCurrent = executionFence(original, options.allowGate === true);
  const binding = structuredClone(currentBinding(original));
  if (!binding.generation) throw new Error('Static review worker creation is not yet confirmed');
  const { deadline = Date.now(), allowGate: _allowGate, ...readOptions } = options;
  const snapshot = (await observeReviewWorkspaceTransport(
    () =>
      routeNativeExecution(binding.ownerPrincipalId, NATIVE_WORKER_READ, {
        ...target(binding),
        ...readOptions,
      }),
    assertCurrent,
    deadline,
    'observation',
  )) as NativeSessionReadResult;
  assertNativeWorkerSnapshot(binding, snapshot);
  assertNativeWorkerSnapshot(currentBinding(ownedRun(runId)), snapshot);
  const command = snapshot.commands.find((receipt) => receipt.commandId === binding.commandId);
  if (command?.accepted && !binding.acceptedAt && !binding.closedAt) {
    await saveContext(
      runId,
      { status: 'working', nativeSession: { ...binding, acceptedAt: new Date().toISOString() } },
      binding,
      assertCurrent,
    );
  }
  // Repair a crash between the acceptance checkpoint and the metrics checkpoint.
  if (command?.accepted && !binding.closedAt) {
    assertCurrent();
    const run = ownedRun(runId);
    if (
      snapshot.session.nativeSessionId &&
      (contextFor(run)?.runnerSessionId !== snapshot.session.nativeSessionId ||
        contextFor(run)?.runnerSessionPath !== (snapshot.session.nativeSessionPath ?? null))
    ) {
      await saveContext(
        runId,
        {
          runnerSessionId: snapshot.session.nativeSessionId,
          runnerSessionPath: snapshot.session.nativeSessionPath ?? null,
          runnerSessionCapturedAt: new Date().toISOString(),
        },
        binding,
        assertCurrent,
      );
    }
    if (run.metrics.runnerSessionId !== snapshot.session.nativeSessionId) {
      await persistRunNow(
        updateRun(runId, {
          metrics: {
            ...run.metrics,
            runnerSessionId: snapshot.session.nativeSessionId,
            runnerSessionPath: null,
          },
        }),
        'workspace reviewer session identity',
      );
    }
  }
  const currentRun = ownedRun(runId);
  const { captureRunnerReasoningReceipt } = await import('../reasoning-receipt.js');
  await captureRunnerReasoningReceipt(currentRun, contextFor(currentRun));
  return snapshot;
}

export function assertReviewWorkspaceCancellation(
  binding: NativeWorkerSessionBinding,
  result: NativeWorkerCancelResult,
): void {
  if (
    !result.cancelled ||
    result.sessionId !== binding.sessionId ||
    result.leaseId !== binding.leaseId ||
    (binding.generation && result.generation !== binding.generation)
  )
    throw new Error('Static review worker cancellation is unconfirmed');
  if (binding.generation && !result.session)
    throw new Error('Static review worker process cleanup requires its current session');
  if (result.session) {
    assertNativeWorkerSnapshot(
      {
        ...binding,
        generation: binding.generation ?? result.session.generation,
      },
      { session: result.session } as NativeSessionReadResult,
    );
    if (
      !['closed', 'failed'].includes(result.session.state) ||
      (result.session.processPid && !result.session.processStopped)
    )
      throw new Error('Static review worker process cleanup is unconfirmed');
  }
}

export async function cancelReviewWorkspaceWorker(runId: string): Promise<void> {
  const run = ownedRun(runId);
  const context = contextFor(run);
  if (!context?.nativeSession) return;
  const { cancelNativeWorkerContext } = await import('./worker.js');
  await cancelNativeWorkerContext(runId, context);
}
