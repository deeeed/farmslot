import path from 'node:path';

import { type AgentContext, primaryRoleForFlow } from '@farmslot/protocol';

import { selectAgentContext, upsertAgentContext } from '../../agents/contexts.js';
import { signalFromAttempt } from '../../agents/runtime-recovery.js';
import { resolveProjectRuntimeDir } from '../../core/config.js';
import { blindTrialWorkerBoundary } from '../../evals/blind-git.js';
import { prepareRetainedRunCapabilities } from '../../run-engine/declared-capabilities.js';
import { RUNNER_LAUNCH_READY_TIMEOUT_MS } from '../../runners/launch-command.js';
import { readLaunchAckSignalSnapshot } from '../../runners/prompt-delivery-evidence.js';
import {
  normalizeRunner,
  runnerRetainedSessionHandoff,
  runnerSupportsInteractivePrompt,
} from '../../runners/registry.js';
import { deliverPromptToLiveRunner } from '../../runners/session-reactivation.js';
import { resolveWorkerDispatchPrompt } from '../../runners/worker-prompt.js';
import { getRun } from '../../runs/store.js';
import {
  REVIEW_FIX_CHECKLIST_TARGET,
  syncChecklistTargetForRole,
  taskDirRelPath,
} from '../../tasks/checklist-target.js';
import { deliverNativeFix } from '../native-fix.js';
import {
  assertNativeReviewOperationCurrent,
  withNativeReviewMutation,
} from '../native-review-operation.js';
import { ensureTmuxTargetReadyForRelaunch, paneHostsRunnerProcess } from '../worker-lifecycle.js';

import { recordReviewFixDeliveryBoundary, rememberReviewFixTurn } from './fix-session.js';
import {
  type FixPromptDeliveryResult,
  type FixPromptRecoveryContext,
  REVIEW_FIX_DELIVERY_UNCONFIRMED,
  reviewFixPrompt,
  type SlotVars,
  windowNameFromTmuxTarget,
} from './types.js';

export interface FixPromptRecoveryDeps {
  getRun: typeof getRun;
  prepareCapabilities?: (runId: string) => Promise<void>;
  resolvePrompt: typeof resolveWorkerDispatchPrompt;
  resolveRuntimeDir: typeof resolveProjectRuntimeDir;
  readLaunchAck: typeof readLaunchAckSignalSnapshot;
  syncChecklistTarget: typeof syncChecklistTargetForRole;
  ensureTarget: typeof ensureTmuxTargetReadyForRelaunch;
  targetHostsRunner?: typeof paneHostsRunnerProcess;
  persistTarget: (
    runId: string,
    run: Pick<NonNullable<ReturnType<typeof getRun>>, 'flowType' | 'agentContexts'>,
    target: AgentContext['target'],
  ) => Promise<void>;
  deliver: typeof deliverPromptToLiveRunner;
  recordDeliveryBoundary?: (
    runId: string,
    context: FixPromptRecoveryContext,
    startedAt: string | undefined,
    generation: number,
  ) => Promise<void>;
  rememberAcceptedTurn?: typeof rememberReviewFixTurn;
}

export const FIX_PROMPT_RECOVERY_DEPS: FixPromptRecoveryDeps = {
  getRun,
  prepareCapabilities: prepareRetainedRunCapabilities,
  resolvePrompt: resolveWorkerDispatchPrompt,
  resolveRuntimeDir: resolveProjectRuntimeDir,
  readLaunchAck: readLaunchAckSignalSnapshot,
  syncChecklistTarget: syncChecklistTargetForRole,
  ensureTarget: ensureTmuxTargetReadyForRelaunch,
  targetHostsRunner: paneHostsRunnerProcess,
  persistTarget: async (runId, run, target) => {
    await upsertAgentContext(runId, 'review-fix', { target });
    const workerRole = primaryRoleForFlow(run.flowType);
    if (run.agentContexts?.some((candidate) => candidate.role === workerRole)) {
      await upsertAgentContext(runId, workerRole, { target });
    }
  },
  deliver: deliverPromptToLiveRunner,
  recordDeliveryBoundary: recordReviewFixDeliveryBoundary,
  rememberAcceptedTurn: rememberReviewFixTurn,
};

async function prepareTmuxFixRecoveryTarget(
  vars: SlotVars,
  runId: string,
  run: NonNullable<ReturnType<typeof getRun>>,
  context: FixPromptRecoveryContext,
  runner: string,
  session: string,
  storedTarget: string,
  taskDir: string,
  deps: FixPromptRecoveryDeps,
): Promise<{ target: string; targetHostsRunner: boolean }> {
  // A gateway restart can leave the shared mark helper pointed back at TASK.md
  // even though the durable fix context still owns REVIEW-FIX.md. Restore
  // the role target before any recovered prompt is delivered, otherwise a
  // completed worker writes SIGNAL.json while recovery waits forever on the
  // scoped fix signal.
  await deps.syncChecklistTarget(vars, taskDir, 'review-fix', {
    ciBaseRef: context.deliveryBaselineRef,
  });
  const target = await deps.ensureTarget(
    vars,
    session,
    storedTarget,
    context.target?.window,
    run.flowType,
  );
  // Only a moved target is rewritten: the stored one keeps the pane id that later proves exit.
  if (target !== storedTarget) {
    await deps.persistTarget(runId, run, {
      session,
      window: windowNameFromTmuxTarget(target),
      pane: null,
      target,
    });
  }
  const targetHostsRunner = deps.targetHostsRunner
    ? await deps.targetHostsRunner(vars, target, runner, undefined, true)
    : true;
  return { target, targetHostsRunner };
}

function checkPriorFixAcceptance(
  context: FixPromptRecoveryContext,
  runner: string,
  priorPromptSendAttempted: boolean,
  deliveryStartedAt: string | undefined,
  launchAckBaseline: Awaited<ReturnType<typeof readLaunchAckSignalSnapshot>>,
): FixPromptDeliveryResult | null {
  if (!priorPromptSendAttempted) return null;
  // The worker acknowledged this exact delivery before the restart: adopt it. A busy worker
  // never answers a re-probe, and a recovery that waits without its turn token times out and
  // sends a new fix pass, which resets the worker's checklist and signal mid-task.
  const accepted = context.promptAcceptance;
  if (
    accepted?.turnToken &&
    accepted.runner === runner &&
    accepted.deliveryStartedAt === deliveryStartedAt
  ) {
    return { status: 'delivered', turnToken: accepted.turnToken };
  }
  // A signal the worker wrote since the recorded send shows it holds this prompt. An older one is
  // an earlier round's or worker's. On the worker's clock, a lagging one only leaves it unconfirmed.
  if (signalFromAttempt(launchAckBaseline, Date.parse(deliveryStartedAt ?? ''))) {
    return { status: 'delivered' };
  }
  return null;
}

function classifyTmuxFixRecoveryFailure(
  result: Extract<Awaited<ReturnType<typeof deliverPromptToLiveRunner>>, { delivered: false }>,
  runner: string,
  priorPromptSendAttempted: boolean,
  targetHostsRunner: boolean,
): FixPromptDeliveryResult {
  if (priorPromptSendAttempted) return { status: 'deferred' };
  if (
    runnerRetainedSessionHandoff(runner) === 'argv-relaunch' &&
    targetHostsRunner &&
    !result.delivered
  ) {
    return { status: 'deferred' };
  }
  return result.disposition === 'hold' && result.retryable === false
    ? { status: 'relaunch-required' }
    : { status: 'deferred' };
}

async function deliverRecoveredTmuxFixPrompt(opts: {
  vars: SlotVars;
  runId: string;
  run: NonNullable<ReturnType<typeof getRun>>;
  context: FixPromptRecoveryContext;
  runner: string;
  target: string;
  targetHostsRunner: boolean;
  taskDir: string;
  taskFile: string;
  attemptStartedAt: string;
  deliveryStartedAt: string | undefined;
  deliveryGeneration: number;
  priorPromptSendAttempted: boolean;
  signalPath: string;
  launchAckBaseline: Awaited<ReturnType<typeof readLaunchAckSignalSnapshot>>;
  basePrompt: string;
  runtimeDir: string;
  timeoutMs: number | undefined;
  deps: FixPromptRecoveryDeps;
}): Promise<FixPromptDeliveryResult> {
  const {
    vars,
    runId,
    run,
    context,
    runner,
    target,
    targetHostsRunner,
    taskDir,
    taskFile,
    attemptStartedAt,
    deliveryStartedAt,
    deliveryGeneration,
    priorPromptSendAttempted,
    signalPath,
    launchAckBaseline,
    basePrompt,
    runtimeDir,
    timeoutMs,
    deps,
  } = opts;
  const primaryContext = selectAgentContext(run, { role: 'primary' });
  // The worker's own mark-start rewrites attemptStartedAt; the delivery boundary is the sent text.
  const result = await deps.deliver({
    vars,
    runId,
    target,
    runnerId: runner,
    sessionId: primaryContext?.runnerSessionId,
    sessionPath: primaryContext?.runnerSessionPath,
    model: context.model ?? run.metrics.model,
    effort: run.effort,
    prompt: reviewFixPrompt(basePrompt, taskDir, taskFile, deliveryStartedAt ?? attemptStartedAt),
    promptMarker: REVIEW_FIX_CHECKLIST_TARGET.checklist,
    safetyTier: run.safetyTier,
    runtimeDir,
    blindTrialBoundary: blindTrialWorkerBoundary(run),
    taskDir,
    taskFile,
    replacementReadySignalPath: primaryContext?.signalFile,
    replacementReadySignalAttemptId: primaryContext?.signalAttemptId,
    launchAckSignalPath: signalPath,
    launchAckBaseline,
    acceptExistingLaunchAck: false,
    priorPromptSendAttempted,
    onPromptMutationStart: async () => {
      if (!priorPromptSendAttempted && deliveryStartedAt)
        await deps.recordDeliveryBoundary?.(runId, context, deliveryStartedAt, deliveryGeneration);
    },
    onPromptMutationConfirmedUntouched: async () => {
      if (!priorPromptSendAttempted)
        await deps.recordDeliveryBoundary?.(runId, context, undefined, deliveryGeneration);
    },
    timeoutMs: timeoutMs ?? RUNNER_LAUNCH_READY_TIMEOUT_MS,
    recovery: { runId },
    sendLogPrefix: 'review-fix-recovery',
    forceBusyPoll: true,
  });
  if (result.delivered) {
    if (result.acknowledgement === 'structured' && result.turnToken && deliveryStartedAt)
      await deps.rememberAcceptedTurn?.(
        runId,
        runner,
        result.turnToken,
        deliveryStartedAt,
        deliveryGeneration,
      );
    return {
      status: 'delivered',
      ...(result.turnToken ? { turnToken: result.turnToken } : {}),
    };
  }
  return classifyTmuxFixRecoveryFailure(
    result,
    runner,
    priorPromptSendAttempted,
    targetHostsRunner,
  );
}

/**
 * Re-submit an already-materialized fix task after restart without rewriting the
 * task or clearing its signal. The retained-session delivery layer owns runner
 * differences and exact prompt acknowledgement; this function only supplies
 * the persisted run/context facts.
 */
export async function resumeReviewFixPromptDelivery(
  vars: SlotVars,
  runId: string,
  context: FixPromptRecoveryContext,
  deps: FixPromptRecoveryDeps = FIX_PROMPT_RECOVERY_DEPS,
  options: {
    priorPromptSendAttempted?: boolean;
    timeoutMs?: number;
  } = {},
): Promise<FixPromptDeliveryResult> {
  assertNativeReviewOperationCurrent();
  if (!deps.getRun(runId)) return { status: 'unsupported' };
  await deps.prepareCapabilities?.(runId);
  assertNativeReviewOperationCurrent();
  const run = deps.getRun(runId);
  if (!run) return { status: 'unsupported' };
  if (run.transport === 'native') {
    if (context.taskFile)
      await withNativeReviewMutation(() =>
        deps.syncChecklistTarget(vars, path.posix.dirname(context.taskFile!), 'review-fix', {
          ciBaseRef: context.deliveryBaselineRef,
        }),
      );
    return deliverNativeFix(runId, context.id);
  }
  const storedTarget = context.target?.target;
  const session = context.target?.session;
  const taskFile = context.taskFile;
  const runner = normalizeRunner(context.runner);
  const priorPromptSendAttempted =
    options.priorPromptSendAttempted ?? Boolean(context.promptDeliveryStartedAt);
  // A runner that cannot take a prompt can still hold a recorded one.
  const interactive = runnerSupportsInteractivePrompt(runner, run.scripted);
  if (
    !storedTarget ||
    !session ||
    !taskFile ||
    !runner ||
    (!interactive && !priorPromptSendAttempted)
  )
    return { status: 'unsupported' };

  const taskDir = path.posix.dirname(taskFile);
  const { target, targetHostsRunner } = await prepareTmuxFixRecoveryTarget(
    vars,
    runId,
    run,
    context,
    runner,
    session,
    storedTarget,
    taskDir,
    deps,
  );
  const attemptStartedAt = context.attemptStartedAt?.trim();
  if (!attemptStartedAt) return { status: 'deferred' };
  const basePrompt = await deps.resolvePrompt(run.project, { taskFile, taskDir });
  const signalRelPath =
    context.signalFile ?? taskDirRelPath(taskDir, REVIEW_FIX_CHECKLIST_TARGET.signal);
  const signalPath = `${vars.remoteRepo}/${signalRelPath}`;
  const launchAckBaseline = await deps.readLaunchAck(vars, signalPath);
  const runtimeDir = await deps.resolveRuntimeDir(run.project);
  if (!targetHostsRunner) return { status: interactive ? 'relaunch-required' : 'unsupported' };
  const deliveryStartedAt = priorPromptSendAttempted
    ? context.promptDeliveryStartedAt
    : new Date().toISOString();
  const priorAcceptance = checkPriorFixAcceptance(
    context,
    runner,
    priorPromptSendAttempted,
    deliveryStartedAt,
    launchAckBaseline,
  );
  if (priorAcceptance) return priorAcceptance;
  if (!interactive) return { status: 'deferred' };
  return deliverRecoveredTmuxFixPrompt({
    vars,
    runId,
    run,
    context,
    runner,
    target,
    targetHostsRunner,
    taskDir,
    taskFile,
    attemptStartedAt,
    deliveryStartedAt,
    deliveryGeneration: run.engineState?.generation ?? 0,
    priorPromptSendAttempted,
    signalPath,
    launchAckBaseline,
    basePrompt,
    runtimeDir,
    timeoutMs: options.timeoutMs,
    deps,
  });
}

export async function reconcileRecoveredFixPromptDelivery(
  vars: SlotVars,
  runId: string,
  context: FixPromptRecoveryContext,
  deps: FixPromptRecoveryDeps = FIX_PROMPT_RECOVERY_DEPS,
  {
    retryIntervalMs = 5_000,
    retryWindowMs = RUNNER_LAUNCH_READY_TIMEOUT_MS,
    readMatchingSignal,
    isActive,
  }: {
    retryIntervalMs?: number;
    retryWindowMs?: number;
    readMatchingSignal?: () => Promise<boolean>;
    isActive?: () => Promise<boolean>;
  } = {},
): Promise<FixPromptDeliveryResult | { status: 'signal-present' }> {
  const deadline = Date.now() + retryWindowMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(retryIntervalMs, deadline - Date.now())),
    );
    assertNativeReviewOperationCurrent();
    if (await readMatchingSignal?.()) return { status: 'signal-present' };
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    const latestContext =
      deps.getRun(runId)?.agentContexts?.find((candidate) => candidate.id === context.id) ??
      context;
    // Activity is not acceptance: preserve observation without sending another copy.
    if (latestContext.promptDeliveryStartedAt && (await isActive?.()))
      return { status: 'deferred' };
    const delivery = await resumeReviewFixPromptDelivery(vars, runId, latestContext, deps, {
      priorPromptSendAttempted: Boolean(latestContext.promptDeliveryStartedAt),
      timeoutMs: remainingMs,
    });
    if (delivery.status !== 'deferred') return delivery;
  }
  return {
    status: 'blocked',
    reason: REVIEW_FIX_DELIVERY_UNCONFIRMED,
  };
}
