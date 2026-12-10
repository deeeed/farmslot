import {
  CONTEXT_TOO_LARGE_ERROR_CODE,
  Methods,
  MONITOR_CONTEXT_TOO_LARGE_DECISION_TYPE,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeWorkerSessionBinding,
  primaryRoleForFlow,
  type Run,
  type WorkerSignal,
} from '@farmslot/protocol';

import { selectAgentContext } from '../../../agents/contexts.js';
import { routeNativeExecution } from '../../../runners/native/node.js';
import { getRun } from '../../../runs/store.js';

/** Bounded timeout for the replay-planning host stop probe (well within Command Center's 15s replay timeout). */
export const NATIVE_DISPATCH_STOP_PROBE_TIMEOUT_MS = 4_000;

export interface NativeDispatchRestartInput {
  existing: Run;
  dispatchIdx: number;
  targetIdx: number;
  adoptedTaskSignal: WorkerSignal | null;
  skipHostProbe?: boolean;
}

export interface ConfirmedStoppedNativeBinding {
  sessionId: string;
  leaseId: string;
  generation: string;
  ownerPrincipalId: string;
  executionNodeId: string;
}

export interface NativeDispatchRestartResolution {
  restart: boolean;
  confirmedStoppedBinding?: ConfirmedStoppedNativeBinding;
}

export type NativeSessionHostProbe = (
  binding: NativeWorkerSessionBinding,
) => Promise<NativeSessionInfo | null>;

function primaryNativeDispatchBinding(
  input: NativeDispatchRestartInput,
): NativeWorkerSessionBinding | null {
  const { existing, dispatchIdx, targetIdx, adoptedTaskSignal } = input;
  if (
    existing.transport !== 'native' ||
    existing.reviewWorkspace ||
    dispatchIdx < 0 ||
    targetIdx !== dispatchIdx ||
    adoptedTaskSignal
  ) {
    return null;
  }
  const primary = selectAgentContext(existing, { role: primaryRoleForFlow(existing.flowType) });
  const binding = primary?.nativeSession;
  if (!binding || binding.recovery) return null;
  return binding;
}

function hasOpenContextTooLargeDecision(existing: Run): boolean {
  return existing.decisions.some(
    (decision) => decision.type === MONITOR_CONTEXT_TOO_LARGE_DECISION_TYPE && !decision.resolvedAt,
  );
}

/**
 * Synchronous check: whether replaying `dispatch` on a native run (without
 * explicit `freshDispatch: true`) already has authoritative host-confirmed stop,
 * lease release (`closedAt || releasedAt`), or an open `context-too-large` block.
 */
export function shouldRestartNativeWorkerOnDispatchReplay(
  input: NativeDispatchRestartInput,
): boolean {
  const binding = primaryNativeDispatchBinding(input);
  return Boolean(
    binding &&
    (binding.closedAt || binding.releasedAt || hasOpenContextTooLargeDecision(input.existing)),
  );
}

function hostSessionRequiresFreshRestart(
  binding: NativeWorkerSessionBinding,
  session: NativeSessionInfo | null,
): 'stopped' | 'context-too-large' | false {
  if (!session || !binding.generation) return false;
  if (session.id !== binding.sessionId) return false;
  if (session.workerLeaseId !== binding.leaseId) return false;
  if (session.generation !== binding.generation) return false;
  if (
    (session.state === 'closed' || session.state === 'failed') &&
    session.processStopped === true
  ) {
    return 'stopped';
  }
  if (session.errorCode === CONTEXT_TOO_LARGE_ERROR_CODE) {
    return 'context-too-large';
  }
  return false;
}

async function defaultProbeNativeSession(
  binding: NativeWorkerSessionBinding,
): Promise<NativeSessionInfo | null> {
  const result = (await routeNativeExecution(
    binding.ownerPrincipalId,
    Methods.NATIVE_SESSION_READ,
    {
      sessionId: binding.sessionId,
      executionNodeId: binding.executionNodeId,
      limit: 1,
    },
  )) as NativeSessionReadResult;
  return result.session ?? null;
}

async function probeWithTimeout(
  probe: NativeSessionHostProbe,
  binding: NativeWorkerSessionBinding,
  timeoutMs: number,
): Promise<NativeSessionInfo | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    return await Promise.race([probe(binding), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Authoritative replay-planning check: restarts in one replay when the gateway
 * binding already records `closedAt || releasedAt`, OR when an accepted binding
 * without `closedAt` is confirmed stopped (`closed`/`failed` + `processStopped`)
 * by the native host for the exact matching `sessionId`, `leaseId`, and `generation`.
 *
 * Skips the host probe when `skipHostProbe` is true (explicit fresh dispatch or
 * runner override already forces restart), bounds the probe to
 * `NATIVE_DISPATCH_STOP_PROBE_TIMEOUT_MS`, and fails closed (`restart: false`)
 * whenever the worker is live, unknown, missing a generation, mismatched, timed
 * out, or the host cannot be reached.
 */
export async function resolveNativeDispatchRestart(
  input: NativeDispatchRestartInput & {
    probeSession?: NativeSessionHostProbe;
    probeTimeoutMs?: number;
  },
): Promise<NativeDispatchRestartResolution> {
  const binding = primaryNativeDispatchBinding(input);
  if (!binding) return { restart: false };
  if (binding.closedAt || binding.releasedAt || hasOpenContextTooLargeDecision(input.existing)) {
    return { restart: true };
  }
  if (input.skipHostProbe || !binding.acceptedAt || !binding.generation) return { restart: false };
  const probe = input.probeSession ?? defaultProbeNativeSession;
  const timeoutMs = input.probeTimeoutMs ?? NATIVE_DISPATCH_STOP_PROBE_TIMEOUT_MS;
  try {
    const session = await probeWithTimeout(probe, binding, timeoutMs);
    const reason = hostSessionRequiresFreshRestart(binding, session);
    if (!reason) return { restart: false };
    return {
      restart: true,
      ...(reason === 'stopped'
        ? {
            confirmedStoppedBinding: {
              sessionId: binding.sessionId,
              leaseId: binding.leaseId,
              generation: binding.generation,
              ownerPrincipalId: binding.ownerPrincipalId,
              executionNodeId: binding.executionNodeId,
            },
          }
        : {}),
    };
  } catch {
    // Host read unavailable or refused: fail closed and preserve the existing binding
    // so an ordinary dispatch replay never tears down a potentially live worker.
    return { restart: false };
  }
}

/**
 * Revalidate under the run transition that the primary native worker binding
 * still matches the exact stopped session/lease/generation proved during replay
 * planning. Prevents a concurrent resume from having its newly started worker
 * cancelled by a stale stop proof.
 */
export function assertConfirmedStoppedBindingCurrent(
  runId: string,
  expected: ConfirmedStoppedNativeBinding | undefined,
  readRun: (id: string) => Run | undefined = getRun,
): void {
  if (!expected) return;
  const current = readRun(runId);
  if (!current) throw new Error(`Run ${runId} changed before native worker restart`);
  const primary = selectAgentContext(current, { role: primaryRoleForFlow(current.flowType) });
  const binding = primary?.nativeSession;
  if (
    !binding ||
    binding.recovery ||
    binding.sessionId !== expected.sessionId ||
    binding.leaseId !== expected.leaseId ||
    binding.generation !== expected.generation
  ) {
    throw new Error(
      'Native worker session changed while confirming stop; retry replay against current run state',
    );
  }
}

export async function restartNativeWorkersForReplay(
  runId: string,
  confirmedStoppedBinding: ConfirmedStoppedNativeBinding | undefined,
  assertNativeReplayCurrent: () => void,
  machineTransitionHeld: boolean,
): Promise<void> {
  const { restartNativeWorkerContexts } = await import('../../../runners/native/worker-restart.js');
  const assertBindingAndReplayCurrent = () => {
    assertNativeReplayCurrent();
    assertConfirmedStoppedBindingCurrent(runId, confirmedStoppedBinding);
  };
  await restartNativeWorkerContexts(runId, assertBindingAndReplayCurrent, {
    machineTransitionHeld,
  });
  assertNativeReplayCurrent();
}

export function isNativeFreshRestartForReplay(
  existing: Run,
  params: { freshDispatch?: boolean },
  nativeDispatchRestart: boolean,
  hasWorkerRunnerOverride: boolean,
  indices: { targetIdx: number; dispatchIdx: number; prepareIdx: number },
): boolean {
  const { targetIdx, dispatchIdx, prepareIdx } = indices;
  return (
    existing.transport === 'native' &&
    targetIdx >= 0 &&
    (params.freshDispatch === true ||
      nativeDispatchRestart ||
      hasWorkerRunnerOverride ||
      targetIdx < dispatchIdx ||
      (prepareIdx >= 0 && targetIdx <= prepareIdx))
  );
}

export function assertNoPendingNativeRecoveryForRestart(existing: Run): void {
  if (
    existing.agentContexts?.some(
      (context) =>
        context.nativeSession?.recovery &&
        !(context.role === 'review' && Boolean(context.nativeSession.stopUnconfirmedAt)),
    )
  ) {
    throw new Error('Reconcile the pending native recovery before restarting its task');
  }
}
