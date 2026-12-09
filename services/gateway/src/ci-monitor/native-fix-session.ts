import { randomUUID } from 'node:crypto';

import { type AgentContext, isTerminalRunStatus } from '@farmslot/protocol';

import { selectAgentContext, upsertAgentContext } from '../agents/contexts.js';
import { prepareRetainedRunCapabilities } from '../run-engine/declared-capabilities.js';
import {
  nativeWorkerLiveStatus,
  NativeWorkerUnboundError,
  readNativeWorkerSnapshot,
} from '../runners/native/worker-control.js';
import { resumeNativeWorker } from '../runners/native/worker-recovery.js';
import type {
  ObservabilityReading,
  RunnerSessionDeliveryState,
} from '../runners/observability-types.js';
import { getRun, persistRunNow } from '../runs/store.js';

const CONTINUATION_SUFFIX =
  'Continue this fix pass. Preserve completed work and do not repeat completed steps.';

export type NativeCiFixWorkerLiveness = 'working' | 'idle' | 'unknown';

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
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

export function assertNativeCiFixRunCurrent(
  runId: string,
  slotId: string,
  generation: number | undefined,
  signal?: AbortSignal,
): void {
  if (signal?.aborted) throw new Error('Native CI fix aborted');
  const current = getRun(runId);
  if (
    !current ||
    isTerminalRunStatus(current.status) ||
    current.slotId !== slotId ||
    current.engineState?.generation !== generation
  ) {
    throw new Error('Native CI fix worker generation changed');
  }
}

export async function readNativeCiFixWorkerLiveness(
  runId: string,
): Promise<NativeCiFixWorkerLiveness> {
  try {
    return nativeWorkerLiveStatus(await readNativeWorkerSnapshot(runId, 'primary'));
  } catch (err) {
    if (err instanceof NativeWorkerUnboundError) return 'idle';
    console.warn(
      `[ci-monitor] run ${runId.slice(0, 8)} — native worker liveness check failed: ${(err as Error).message}`,
    );
    return 'unknown';
  }
}

export async function isNativeCiFixWorkerAlive(
  runId: string,
  options?: { treatUnknownAsAlive?: boolean },
): Promise<boolean> {
  const status = await readNativeCiFixWorkerLiveness(runId);
  if (status === 'working') return true;
  return Boolean(options?.treatUnknownAsAlive && status === 'unknown');
}

export async function relaunchNativeCiFixWorker(
  runId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const run = getRun(runId);
  if (!run || run.transport !== 'native' || !run.slotId) return false;
  const slotId = run.slotId;
  const generation = run.engineState?.generation;
  try {
    await prepareRetainedRunCapabilities(runId);
    await resumeNativeWorker(runId, {
      purpose: 'ci-fix',
      signal,
      assertCurrent: () => assertNativeCiFixRunCurrent(runId, slotId, generation, signal),
    });
    return (await readNativeCiFixWorkerLiveness(runId)) === 'working';
  } catch (err) {
    console.warn(
      `[ci-monitor] run ${runId.slice(0, 8)} — native worker relaunch failed: ${(err as Error).message}`,
    );
    return false;
  }
}

export async function readNativeCiFixTurnState(
  runId: string,
  contextId: string,
  expectedCommand?: string,
): Promise<ObservabilityReading<RunnerSessionDeliveryState> | null> {
  try {
    const run = getRun(runId);
    const context = run && selectAgentContext(run, { contextId });
    if (!context || context.role !== 'ci-fix') return null;
    const commandId = expectedCommand ?? context.nativeCommandId;
    if (!commandId) return null;
    const snapshot = await readNativeWorkerSnapshot(runId, undefined, contextId);
    const receipt = snapshot.commands.find((item) => item.commandId === commandId);
    const active = Boolean(
      receipt &&
      (receipt.accepted || receipt.queued) &&
      receipt.generation === snapshot.session.generation &&
      !receipt.outcome &&
      !snapshot.session.processStopped,
    );
    return {
      value: active ? 'active' : 'idle',
      source: 'hook',
      confidence: 'high',
      observedAt: Date.now(),
      sessionId: snapshot.session.nativeSessionId,
      turnToken: commandId,
    };
  } catch (err) {
    console.warn(
      `[ci-monitor] run ${runId.slice(0, 8)} — failed to read native CI fix turn state: ${(err as Error).message}`,
    );
    return null;
  }
}

export async function rotateNativeCiFixContinuationCommand(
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
