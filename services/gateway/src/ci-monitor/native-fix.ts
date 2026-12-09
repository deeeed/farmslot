import { randomUUID } from 'node:crypto';

import { type AgentContext, isTerminalRunStatus } from '@farmslot/protocol';

import { selectAgentContext, upsertAgentContext } from '../agents/contexts.js';
import { resolveNativeContext } from '../agents/native-context.js';
import { RUNNER_LAUNCH_READY_TIMEOUT_MS } from '../runners/launch-command.js';
import {
  readNativeWorkerSnapshot,
  sendNativeWorkerInstruction,
} from '../runners/native/worker-control.js';
import type {
  ObservabilityReading,
  RunnerActivity,
  RunnerSessionDeliveryState,
} from '../runners/observability-types.js';
import { getRun, persistRunNow, updateRun } from '../runs/store.js';
import { watchContext } from '../tasks/watcher.js';

import {
  assertNativeCiFixRunCurrent,
  readNativeCiFixTurnState,
  relaunchNativeCiFixWorker,
} from './native-fix-session.js';
export {
  isNativeCiFixWorkerAlive,
  type NativeCiFixWorkerLiveness,
  readNativeCiFixTurnState,
  readNativeCiFixWorkerLiveness,
  relaunchNativeCiFixWorker,
} from './native-fix-session.js';

const DEFAULT_NATIVE_CI_FIX_RETRY_POLL_MS = 500;
const CONTINUATION_SUFFIX =
  'Continue this fix pass. Preserve completed work and do not repeat completed steps.';

export type NativeCiFixDeliveryAttempt =
  | { status: 'delivered'; turnToken: string; sendAttempted: true }
  | {
      status: 'interrupted-prior-generation';
      turnToken: string;
      sendAttempted: true;
      reason: string;
    }
  | { status: 'attempted'; sendAttempted: true; reason: string }
  | { status: 'deferred'; sendAttempted: false; reason: string }
  | { status: 'relaunch-required'; sendAttempted: false; reason: string };

export interface NativeCiFixDispatchResult {
  sent: boolean;
  sendAttempted: boolean;
  turnToken?: string;
  deferredReason: string | null;
  context: AgentContext;
}

export interface NativeCiFixDeliveredSession {
  sent: boolean;
  sendAttempted: boolean;
  acceptedTurnToken?: string;
  deferredReason: string | null;
  contextId: string;
  readTurnState: () => Promise<ObservabilityReading<RunnerSessionDeliveryState> | null>;
  readActivity: () => Promise<ObservabilityReading<RunnerActivity> | null>;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function prepareNativeCiFix(input: {
  runId: string;
  taskFile: string;
  signalFile: string;
  prompt: string;
  deliveryBaselineRef: string;
  signal?: AbortSignal;
}): Promise<AgentContext> {
  if (input.signal?.aborted) throw new Error('Native CI fix aborted');
  const run = getRun(input.runId);
  const primary = run && selectAgentContext(run, { role: 'primary' });
  const binding = primary?.nativeSession;
  if (
    !run ||
    !run.slotId ||
    run.transport !== 'native' ||
    !primary ||
    !binding?.acceptedAt ||
    binding.closedAt ||
    binding.releasedAt ||
    isTerminalRunStatus(run.status)
  ) {
    throw new Error('Native CI fix requires the current accepted worker lease');
  }
  const slotId = run.slotId;
  const generation = run.engineState?.generation;
  const commandId = randomUUID();
  const context = await upsertAgentContext(
    run.id,
    'ci-fix',
    {
      status: 'launching',
      promptDeliveryStartedAt: undefined,
      ciFixPrompt: input.prompt,
      deliveryBaselineRef: input.deliveryBaselineRef,
      taskFile: input.taskFile,
      signalFile: input.signalFile,
      runner: primary.runner,
      model: primary.model,
      runnerSessionId: primary.runnerSessionId,
      target: null,
      nativeSessionOwner: {
        contextId: primary.id,
        sessionId: binding.sessionId,
        leaseId: binding.leaseId,
      },
      nativeCommandId: commandId,
      nativeCommandText: input.prompt,
    },
    {
      guard: async () => {
        assertNativeCiFixRunCurrent(run.id, slotId, generation, input.signal);
        return true;
      },
      mirrorIf: (slot) => slot.current_run_id === run.id,
    },
  );
  if (!context?.slotId) throw new Error('Native CI fix context has no owned slot');
  await persistRunNow(
    updateRun(run.id, { activeTaskFile: input.taskFile }),
    'native ci-fix instruction',
  );
  return context;
}

async function rotateContinuationCommand(
  runId: string,
  contextId: string,
  slotId: string,
  generation: number | undefined,
  signal?: AbortSignal,
): Promise<AgentContext | null> {
  const newCommandId = randomUUID();
  const updated = await upsertAgentContext(
    runId,
    'ci-fix',
    { id: contextId },
    {
      mirrorIf: (slot) => slot.current_run_id === runId,
      resolvePatch: (current) => {
        assertNativeCiFixRunCurrent(runId, slotId, generation, signal);
        if (!current?.nativeCommandText) {
          throw new Error('Native CI fix instruction unavailable for continuation');
        }
        const text = current.nativeCommandText.includes(CONTINUATION_SUFFIX)
          ? current.nativeCommandText
          : `${current.nativeCommandText}\n${CONTINUATION_SUFFIX}`;
        return {
          status: 'launching',
          nativeCommandId: newCommandId,
          nativeCommandText: text,
          promptDeliveryStartedAt: undefined,
        };
      },
    },
  );
  const runAfter = getRun(runId);
  if (runAfter) await persistRunNow(runAfter, 'native ci-fix continuation command');
  return updated;
}

function classifyExistingSnapshot(
  snapshot: Awaited<ReturnType<typeof readNativeWorkerSnapshot>>,
  commandId: string,
): NativeCiFixDeliveryAttempt | null {
  const receipt = snapshot.commands.find((item) => item.commandId === commandId);
  if (receipt?.accepted) {
    if (receipt.generation === snapshot.session.generation) {
      return { status: 'delivered', turnToken: commandId, sendAttempted: true };
    }
    return {
      status: 'interrupted-prior-generation',
      turnToken: commandId,
      sendAttempted: true,
      reason: 'native CI fix command belonged to an earlier stopped generation',
    };
  }
  if (snapshot.session.processStopped) {
    return {
      status: 'relaunch-required',
      sendAttempted: false,
      reason: 'native worker process stopped before CI fix delivery',
    };
  }
  if (receipt?.queued && !receipt.outcome && receipt.generation === snapshot.session.generation) {
    return {
      status: 'attempted',
      sendAttempted: true,
      reason: 'native CI fix command is queued; waiting for acceptance',
    };
  }
  if (receipt?.state === 'failed') {
    return {
      status: 'deferred',
      sendAttempted: false,
      reason: 'native CI fix command failed before acceptance',
    };
  }
  if (!receipt && (snapshot.session.state !== 'idle' || snapshot.pendingRequests.length > 0)) {
    return {
      status: 'deferred',
      sendAttempted: false,
      reason:
        snapshot.pendingRequests.length > 0
          ? 'native worker has pending approval or question'
          : `native worker is ${snapshot.session.state}`,
    };
  }
  return null;
}

export async function deliverNativeCiFixOnce(
  runId: string,
  contextId: string,
  signal?: AbortSignal,
): Promise<NativeCiFixDeliveryAttempt> {
  const run = getRun(runId);
  const context = run && selectAgentContext(run, { contextId });
  const resolved = run && resolveNativeContext(run, context);
  if (
    !run ||
    !context ||
    !context.slotId ||
    context.role !== 'ci-fix' ||
    !resolved ||
    !context.nativeCommandId ||
    !context.nativeCommandText
  ) {
    throw new Error('Native CI fix instruction or worker lease is unavailable');
  }
  const slotId = context.slotId;
  const generation = run.engineState?.generation;
  const commandId = context.nativeCommandId;
  const assertCurrent = () => assertNativeCiFixRunCurrent(runId, slotId, generation, signal);
  assertCurrent();
  const snapshot = await readNativeWorkerSnapshot(runId, undefined, contextId);
  assertCurrent();
  const classified = classifyExistingSnapshot(snapshot, commandId);
  if (classified) return classified;
  await upsertAgentContext(
    runId,
    'ci-fix',
    { id: contextId },
    {
      mirrorIf: (slot) => slot.current_run_id === runId,
      resolvePatch: (current) => {
        assertCurrent();
        if (!current || current.nativeCommandId !== commandId) {
          throw new Error('Native CI fix attempt changed before delivery');
        }
        return {
          promptDeliveryStartedAt: current.promptDeliveryStartedAt ?? new Date().toISOString(),
        };
      },
    },
  );
  const runAfterBoundary = getRun(runId);
  if (runAfterBoundary) await persistRunNow(runAfterBoundary, 'native ci-fix delivery boundary');
  const result = await sendNativeWorkerInstruction({
    runId,
    slotId,
    contextId,
    key: commandId,
    commandId,
    text: context.nativeCommandText,
    assertCurrent,
  });
  if (result === 'confirmed') {
    return { status: 'delivered', turnToken: commandId, sendAttempted: true };
  }
  if (result === 'queued' || result === 'attempted') {
    return {
      status: 'attempted',
      sendAttempted: true,
      reason:
        result === 'queued'
          ? 'native CI fix command queued; waiting for acceptance'
          : 'native CI fix command sent; waiting for acceptance',
    };
  }
  return {
    status: 'deferred',
    sendAttempted: false,
    reason: 'native worker was not ready to accept CI fix command',
  };
}

async function activateNativeCiFixContext(
  runId: string,
  slotId: string,
  contextId: string,
  fallback: AgentContext,
): Promise<AgentContext> {
  const updated = await upsertAgentContext(
    runId,
    'ci-fix',
    {
      id: contextId,
      status: 'working',
      promptDeliveryStartedAt: fallback.promptDeliveryStartedAt ?? new Date().toISOString(),
    },
    { mirrorIf: (slot) => slot.current_run_id === runId },
  );
  const active = updated ?? fallback;
  await watchContext(slotId, active);
  return active;
}

export async function dispatchNativeCiFix(input: {
  runId: string;
  slotId: string;
  taskFile: string;
  signalFile: string;
  prompt: string;
  beforeSha: string;
  recoveredContext: AgentContext | null;
  signal: AbortSignal;
  hasTerminalEvidence?: () => Promise<boolean>;
  retryWindowMs?: number;
  retryIntervalMs?: number;
}): Promise<NativeCiFixDispatchResult> {
  const context =
    input.recoveredContext ??
    (await prepareNativeCiFix({
      runId: input.runId,
      taskFile: input.taskFile,
      signalFile: input.signalFile,
      prompt: input.prompt,
      deliveryBaselineRef: input.beforeSha,
      signal: input.signal,
    }));
  const retryWindowMs = input.retryWindowMs ?? RUNNER_LAUNCH_READY_TIMEOUT_MS;
  const retryIntervalMs = input.retryIntervalMs ?? DEFAULT_NATIVE_CI_FIX_RETRY_POLL_MS;
  const deadline = Date.now() + retryWindowMs;
  let sendAttempted = Boolean(context.promptDeliveryStartedAt);
  let relaunched = false;
  let continuedInterrupted = false;
  let lastReason: string | null = null;

  do {
    if (input.signal.aborted) break;
    const latestRun = getRun(input.runId);
    if (!latestRun || isTerminalRunStatus(latestRun.status)) break;
    let attempt: NativeCiFixDeliveryAttempt;
    try {
      attempt = await deliverNativeCiFixOnce(input.runId, context.id, input.signal);
    } catch (err) {
      const runAfterErr = getRun(input.runId);
      const currentContext = runAfterErr
        ? selectAgentContext(runAfterErr, { contextId: context.id })
        : null;
      if (currentContext?.promptDeliveryStartedAt) sendAttempted = true;
      lastReason = (err as Error).message;
      console.warn(
        `[ci-monitor] run ${input.runId.slice(0, 8)} — native CI fix send failed: ${lastReason}`,
      );
      break;
    }
    if (attempt.status === 'delivered') {
      const active = await activateNativeCiFixContext(
        input.runId,
        input.slotId,
        context.id,
        context,
      );
      return {
        sent: true,
        sendAttempted: true,
        turnToken: attempt.turnToken,
        deferredReason: null,
        context: active,
      };
    }
    lastReason = attempt.reason;
    if (attempt.sendAttempted) sendAttempted = true;
    if (attempt.status === 'interrupted-prior-generation') {
      if (await input.hasTerminalEvidence?.()) {
        const active = await activateNativeCiFixContext(
          input.runId,
          input.slotId,
          context.id,
          context,
        );
        return {
          sent: true,
          sendAttempted: true,
          turnToken: attempt.turnToken,
          deferredReason: null,
          context: active,
        };
      }
      if (!continuedInterrupted) {
        continuedInterrupted = true;
        await rotateContinuationCommand(
          input.runId,
          context.id,
          input.slotId,
          latestRun.engineState?.generation,
          input.signal,
        );
        continue;
      }
      break;
    }
    if (attempt.status === 'relaunch-required') {
      const canRelaunch =
        !relaunched && (latestRun.mode === 'autonomous' || latestRun.mode === 'validation');
      if (canRelaunch) {
        relaunched = true;
        if (await relaunchNativeCiFixWorker(input.runId, input.signal)) continue;
      }
      break;
    }
    await sleepAbortable(
      Math.min(retryIntervalMs, Math.max(0, deadline - Date.now())),
      input.signal,
    );
  } while (Date.now() < deadline && !input.signal.aborted);

  const latestRunAtEnd = getRun(input.runId);
  const latestContext =
    (latestRunAtEnd ? selectAgentContext(latestRunAtEnd, { contextId: context.id }) : null) ??
    context;
  const finalContext = sendAttempted
    ? await activateNativeCiFixContext(input.runId, input.slotId, context.id, latestContext)
    : latestContext;
  return { sent: false, sendAttempted, deferredReason: lastReason, context: finalContext };
}

export async function deliverNativeCiFixForAttempt(input: {
  runId: string;
  slotId: string;
  taskFile: string;
  signalFile: string;
  prompt: string;
  beforeSha: string;
  recoveredContext: AgentContext | null;
  signal: AbortSignal;
  hasTerminalEvidence?: () => Promise<boolean>;
  retryWindowMs?: number;
  retryIntervalMs?: number;
}): Promise<NativeCiFixDeliveredSession> {
  const delivery = await dispatchNativeCiFix(input);
  console.log(
    `[ci-monitor] run ${input.runId.slice(0, 8)} — native CI fix nudge ${delivery.sent ? 'sent' : 'NOT delivered (retry window exhausted)'} to context ${delivery.context.id}${!delivery.sent && delivery.deferredReason ? `: ${delivery.deferredReason}` : ''}`,
  );
  const contextId = delivery.context.id;
  const turnToken = delivery.turnToken;
  return {
    sent: delivery.sent,
    sendAttempted: delivery.sendAttempted,
    acceptedTurnToken: turnToken,
    deferredReason: delivery.deferredReason,
    contextId,
    readTurnState: () => readNativeCiFixTurnState(input.runId, contextId, turnToken),
    readActivity: async () => {
      const state = await readNativeCiFixTurnState(input.runId, contextId, turnToken);
      if (state?.value !== 'active') return null;
      return {
        value: 'tool-running',
        source: 'hook',
        confidence: 'high',
        observedAt: state.observedAt,
      };
    },
  };
}
