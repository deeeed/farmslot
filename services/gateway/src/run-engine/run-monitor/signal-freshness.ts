// Worker signal freshness, context binding, and terminal-contract hold policies.
import {
  PipelineSteps,
  type Run,
  type WorkerSignal,
  type WorkerTerminalContractDocument,
} from '@farmslot/protocol';

import {
  isTerminalWorkerSignal,
  normalizeWorkerSignal,
  parseStrictIsoMs,
  signalFreshAfterAll,
  signalNewerThanRecorded,
} from '../../tasks/worker-signals.js';

import type {
  FreshnessAgentContext,
  FreshnessRunContext,
  MonitorContextIdentity,
} from './types.js';

function matchingSignalContext(
  run: Pick<FreshnessRunContext, 'agentContexts'>,
  signal: WorkerSignal,
): FreshnessAgentContext | undefined {
  if (!run.agentContexts?.length) return undefined;
  if (signal.contextId) {
    const exact = run.agentContexts.find((ctx) => ctx.id === signal.contextId);
    if (exact) return exact;
  }
  if (signal.role) {
    const byRole = run.agentContexts.find((ctx) => ctx.role === signal.role);
    if (byRole) return byRole;
  }
  return run.agentContexts[0];
}

function isBlockedAttemptReplacementFresh(run: FreshnessRunContext, signal: WorkerSignal): boolean {
  const monitor = run.steps.find((step) => step.name === PipelineSteps.MONITOR);
  const previous = normalizeWorkerSignal(monitor?.outputs?.workerSignal);
  const blockedAt = previous.ok ? parseStrictIsoMs(previous.signal.timestamp) : null;
  const signalAt = parseStrictIsoMs(signal.timestamp);
  return (
    run.status === 'blocked' &&
    monitor?.status === 'done' &&
    previous.ok &&
    previous.signal.status === 'blocked' &&
    Boolean(signal.attemptId) &&
    blockedAt !== null &&
    signalAt !== null &&
    signalAt > blockedAt
  );
}

export function isWorkerSignalFreshForRun(run: FreshnessRunContext, signal: WorkerSignal): boolean {
  const dispatch = run.steps.find((step) => step.name === PipelineSteps.DISPATCH);
  const sentBackSignal = dispatch?.outputs?.completionSendBackSignal;
  if (sentBackSignal !== undefined) {
    // Survives monitor replay and gateway restart, including native leases and
    // bound attempts whose launch times deliberately remain unchanged.
    if (!signalNewerThanRecorded(sentBackSignal, signal)) return false;
  }
  const monitorOutputs = run.steps.find((s) => s.name === PipelineSteps.MONITOR)?.outputs;
  if (monitorOutputs?.reason === 'interactive-worker-operator-owned') {
    // Resume must not consume the same finding and immediately pause again.
    if (!signalNewerThanRecorded(monitorOutputs.workerSignal, signal)) return false;
  }
  const context = matchingSignalContext(run, signal);
  const native = context?.nativeSession;
  if (native) {
    // Reconciliation and monitor restart do not create a new native task. Their
    // controller timestamps cannot invalidate a signal already written by this lease.
    const launchAt = parseStrictIsoMs(native.launchRequestedAt);
    const signalAt = parseStrictIsoMs(signal.timestamp);
    return !native.releasedAt && launchAt !== null && signalAt !== null && signalAt >= launchAt;
  }
  if (context?.signalAttemptId) {
    // Continue/restart resets the monitor's timeout budget, not the worker task.
    // The bound attempt is authoritative even when gateway and worker clocks differ.
    if (signal.attemptId === context.signalAttemptId)
      return parseStrictIsoMs(signal.timestamp) !== null;
    // An explicitly blocked attempt can be replaced in place. Validate the
    // new signal through the normal artifact contract before replaying it.
    return isBlockedAttemptReplacementFresh(run, signal);
  }
  // Legacy signals follow task launch boundaries, never the monitor timeout clock.
  const durableFreshnessFloors = [
    // A fast worker can finish before dispatch's acknowledgement wait returns.
    dispatch?.startedAt ?? dispatch?.completedAt,
    context?.attemptStartedAt ?? context?.startedAt,
  ];
  if (durableFreshnessFloors.some(Boolean)) {
    return signalFreshAfterAll(signal, durableFreshnessFloors);
  }
  return signalFreshAfterAll(signal, [
    run.monitorState?.startedAt ??
      run.steps.find((s) => s.name === PipelineSteps.MONITOR)?.startedAt,
  ]);
}

export function bindSignalToMonitorContext(
  signal: WorkerSignal,
  monitorContext?: MonitorContextIdentity | null,
): WorkerSignal {
  return {
    ...signal,
    role: signal.role ?? monitorContext?.role,
    contextId: signal.contextId ?? monitorContext?.id,
  };
}

export function signalMatchesMonitorContext(
  signal: WorkerSignal,
  monitorContext?: MonitorContextIdentity | null,
): boolean {
  if (!monitorContext) return true;
  // Legacy signals (pre-0.4.0) omit role and contextId. Accept them for any
  // monitor context — the slot's task watcher already scoped the signal file
  // to the right task directory, so the signal belongs to this run's worker.
  if (!signal.role && !signal.contextId) return true;
  if (monitorContext.id && signal.contextId && signal.contextId !== monitorContext.id) return false;
  if (monitorContext.role && signal.role && signal.role !== monitorContext.role) return false;
  return true;
}

/**
 * True when a signal qualifies to auto-resolve a pending interactive_handoff:
 * a FRESH TERMINAL signal that matches the monitor context. Mirrors the freshness
 * rule the `signal-written` action applies via probeWorkerSignalForRun, so a stale
 * terminal signal (predating the worker context) and any non-terminal signal
 * (e.g. `status: running`) are both rejected.
 */
export function isFreshTerminalHandoffSignal(
  run: FreshnessRunContext,
  signal: WorkerSignal,
  monitorContext?: MonitorContextIdentity | null,
): boolean {
  const bound = bindSignalToMonitorContext(signal, monitorContext);
  if (!isTerminalWorkerSignal(bound)) return false;
  if (!signalMatchesMonitorContext(bound, monitorContext)) return false;
  // Unattended resolution must PROVE freshness. The shared freshness helpers
  // treat an unparseable timestamp as fresh (lenient for operator-confirmed
  // paths), which here would let a corrupt or timestamp-less SIGNAL.json
  // resolve a handoff with nobody watching — so require a strictly-shaped,
  // parseable timestamp (Date.parse alone accepts trailing junk).
  if (parseStrictIsoMs(bound.timestamp) === null) return false;
  return isWorkerSignalFreshForRun(run, bound);
}

export function shouldHoldForMissingTerminalSignal(
  contract: Pick<WorkerTerminalContractDocument, 'requireSignal'> | null | undefined,
  run: Pick<Run, 'flowType' | 'mode' | 'transport'>,
): boolean {
  if (run.transport === 'native') return true;
  if (contract) return contract.requireSignal;
  if (run.flowType === 'pr-complete' && run.mode === 'interactive') return false;
  return true;
}

export function shouldHoldForInteractivePrComplete(run: Pick<Run, 'flowType' | 'mode'>): boolean {
  return run.flowType === 'pr-complete' && run.mode === 'interactive';
}
