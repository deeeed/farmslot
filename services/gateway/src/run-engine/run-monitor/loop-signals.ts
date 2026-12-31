// Monitor push-signal subscription, operator-wait projection, and SIGNAL.json polling.
import {
  type AgentContext,
  Events,
  isLightweightInteractiveDevRun,
  type LeadDrivenRunState,
  leadDrivenState,
  type Run,
  type WorkerSignal,
  type WorkerSignalProbeResult,
} from '@farmslot/protocol';

import { getRun, updateRun, updateRunStep } from '../../runs/store.js';
import { onWorkerSignal } from '../../tasks/watcher.js';
import { isTerminalWorkerSignal, normalizeWorkerSignal } from '../../tasks/worker-signals.js';
import {
  artifactContractWorkerInstruction,
  artifactTerminalCommandForSignal,
} from '../../tasks/worker-terminal-contract.js';
import { leadWaitMs } from '../lead-driven-state.js';
import { operatorWaitDurationMs } from '../operator-wait.js';

import {
  createMonitorDecision,
  currentMonitorContext,
  type MonitorLoopContext,
} from './loop-context.js';
import { artifactContractNoticeText, sendOneShotWorkerInstruction } from './nudges.js';
import { broadcastMonitorEvent } from './runtime.js';
import {
  bindSignalToMonitorContext,
  isWorkerSignalFreshForRun,
  signalMatchesMonitorContext,
} from './signal-freshness.js';
import { probeWorkerSignalForRun, resolveSignalJsonPathForRun } from './signals.js';
import type { ArtifactContractNotice, ArtifactTerminalCommand, MonitorState } from './types.js';

export function subscribeToMonitorPushSignals(ctx: MonitorLoopContext): () => void {
  const signalHandler = (sigSlotId: string, sigRunId: string | null, ws: WorkerSignal) => {
    if (sigSlotId !== ctx.slotId) return;
    if (sigRunId && sigRunId !== ctx.runId) return;
    const normalized = normalizeWorkerSignal(ws);
    if (!normalized.ok) {
      console.warn(
        `[run-monitor] run ${ctx.runId.slice(0, 8)} — ignoring invalid push signal: ${normalized.reason}`,
      );
      return;
    }
    const monitorCtx = currentMonitorContext(ctx);
    const bound = bindSignalToMonitorContext(normalized.signal, monitorCtx);
    if (!signalMatchesMonitorContext(bound, monitorCtx)) return;
    if (isTerminalWorkerSignal(bound) || bound.waitingForOperator || bound.operatorWaitIntervals) {
      const latestRun = getRun(ctx.runId) ?? ctx.initialRun;
      if (!isWorkerSignalFreshForRun(latestRun, bound)) {
        console.log(
          `[run-monitor] run ${ctx.runId.slice(0, 8)} — ignoring stale push signal: status=${bound.status} timestamp=${bound.timestamp}`,
        );
        return;
      }
      ctx.pushedTerminalSignal = true;
      console.log(
        `[run-monitor] run ${ctx.runId.slice(0, 8)} — push signal candidate: status=${bound.status} outcome=${bound.outcome ?? '-'}`,
      );
      ctx.signalResolve?.();
    }
  };
  return onWorkerSignal(signalHandler);
}

function resolveOwnedWaitSignal(
  ctx: MonitorLoopContext,
  current: Run,
  context: AgentContext | null | undefined,
): WorkerSignal | undefined {
  const candidate = ctx.latestSignal;
  if (!candidate || !context?.signalAttemptId) return undefined;
  if (candidate.attemptId !== context.signalAttemptId) return undefined;
  if (!signalMatchesMonitorContext(candidate, context)) return undefined;
  if (!isWorkerSignalFreshForRun(current, candidate)) return undefined;
  return candidate;
}

function updateOperatorWaitTimings(
  state: MonitorState,
  alive: boolean,
  ownedSignal: WorkerSignal | undefined,
  hasPolicyWait: boolean,
): void {
  if (!alive) return;
  if (hasPolicyWait && !ownedSignal?.waitingForOperator) {
    state.operatorWaitMs = Math.max(0, Date.now() - state.startedAt);
    return;
  }
  if (!ownedSignal) return;
  state.operatorWaitMs = operatorWaitDurationMs(ownedSignal, state.startedAt, Date.now());
  const resumed = ownedSignal.operatorWaitIntervals?.at(-1);
  if (!resumed) return;
  const resumedAt = Date.parse(resumed.until);
  if (resumedAt > state.operatorResumedAt) {
    state.operatorResumedAt = resumedAt;
    state.lastPaneChangeAt = Math.max(state.lastPaneChangeAt, resumedAt);
  }
}

/** A lead-driven run pauses its clocks only on the lead's turn (ADR-088). */
function interactivePolicyWait(run: Run, state: MonitorState) {
  const lead = leadDrivenState(run);
  if (lead)
    return lead.waitingOn === 'lead' && lead.waitingSince
      ? { who: 'lead' as const, reason: 'Waiting on the lead', since: lead.waitingSince }
      : undefined;
  return isLightweightInteractiveDevRun(run)
    ? {
        who: 'operator' as const,
        reason: 'Interactive development is operator-driven',
        since: new Date(state.startedAt).toISOString(),
      }
    : undefined;
}

function updateLeadWaitTimings(
  state: MonitorState,
  alive: boolean,
  lead: Partial<LeadDrivenRunState>,
): void {
  if (!alive) return;
  state.operatorWaitMs = leadWaitMs(lead);
  // Inactivity is measured from the message that ended the wait.
  if (lead.waitingOn === 'worker' && lead.waitingSince)
    state.operatorResumedAt = Math.max(state.operatorResumedAt, Date.parse(lead.waitingSince));
}

// The monitor owns this projection; the raw signal alone never establishes health.
export function recordOperatorWait(ctx: MonitorLoopContext, alive: boolean): boolean {
  const current = getRun(ctx.runId);
  if (ctx.signal.aborted || !current || (current.engineState?.generation ?? 0) !== ctx.generation) {
    return false;
  }
  const context = currentMonitorContext(ctx);
  if (alive) {
    ctx.hostLossWait = undefined;
    ctx.hostLossPolledAt = undefined;
    ctx.state.hostLoss = undefined;
  }
  const ownedSignal = resolveOwnedWaitSignal(ctx, current, context);
  const policyWait = context?.id ? interactivePolicyWait(current, ctx.state) : undefined;
  const wait = ctx.hostLossWait ?? ownedSignal?.waitingForOperator ?? policyWait;
  const inActivePhase = ['monitoring', 'reviewing', 'fixing'].includes(current.status);
  const waiting =
    (alive || ctx.hostLossWait) && inActivePhase && context?.id && wait
      ? {
          ...wait,
          contextId: context.id,
          attemptId: ownedSignal?.attemptId ?? context.nativeSession?.leaseId ?? current.id,
        }
      : undefined;
  const lead = leadDrivenState(current);
  if (lead && !ownedSignal?.waitingForOperator) updateLeadWaitTimings(ctx.state, alive, lead);
  else updateOperatorWaitTimings(ctx.state, alive, ownedSignal, Boolean(policyWait));
  if (
    JSON.stringify(current.waitingForOperator) !== JSON.stringify(waiting) ||
    (waiting && current.waitingForOperator !== ctx.projectedWait)
  ) {
    updateRun(ctx.runId, { waitingForOperator: waiting });
    broadcastMonitorEvent(Events.RUN_UPDATED, { run: getRun(ctx.runId) });
  }
  ctx.projectedWait = getRun(ctx.runId)?.waitingForOperator;
  return !!waiting;
}

async function notifyArtifactContractRejection(
  ctx: MonitorLoopContext,
  message: string,
  terminalCommand: ArtifactTerminalCommand,
): Promise<ArtifactContractNotice> {
  const currentRun = getRun(ctx.runId) ?? ctx.initialRun;
  if (currentRun.metrics.runner === 'scripted') return 'no-worker';
  const context = currentMonitorContext(ctx);
  try {
    return await sendOneShotWorkerInstruction(
      ctx.runId,
      ctx.slotId,
      {
        text: artifactContractWorkerInstruction(message, terminalCommand),
        key: 'artifact-contract',
        channel: 'artifact-contract',
      },
      context?.role,
      context?.id,
    );
  } catch (err) {
    // The durable blocked decision is the recovery path. A tmux throw here never
    // touched the pane; a native one may come after the host took the notice.
    console.warn(
      `[run-monitor] run ${ctx.runId.slice(0, 8)} — artifact-contract worker notification failed: ${(err as Error).message}`,
    );
    return currentRun.transport === 'native' ? 'attempted' : 'not-attempted';
  }
}

async function handleArtifactContractRejection(
  ctx: MonitorLoopContext,
  probe: WorkerSignalProbeResult,
): Promise<WorkerSignal | undefined> {
  console.warn(
    `[run-monitor] run ${ctx.runId.slice(0, 8)} — ${probe.message.replace(/\n/g, ' | ')}`,
  );
  updateRunStep(ctx.runId, 'monitor', {
    detail: `Completion artifact contract rejected: ${probe.message.slice(0, 1000)}`,
  });
  const terminalCommand = probe.signal
    ? (artifactTerminalCommandForSignal(probe.signal) ?? 'complete')
    : 'complete';
  if (ctx.lastArtifactContractMessage !== probe.message) {
    ctx.lastArtifactContractMessage = probe.message;
    ctx.artifactContractNotice = await notifyArtifactContractRejection(
      ctx,
      probe.message,
      terminalCommand,
    );
  }
  const actionId = await createMonitorDecision(
    ctx,
    ctx.runId,
    'interactive_handoff',
    `Completion is blocked by the worker artifact contract. ${artifactContractNoticeText(ctx.artifactContractNotice, terminalCommand)} The run will resume automatically after a valid fresh signal.\n\n${probe.message}`,
  );
  if (actionId === 'abort') return undefined;
  const retry = await probeWorkerSignalForRun(ctx.runId, ctx.slotId, currentMonitorContext(ctx));
  if (retry.ok) {
    ctx.lastArtifactContractMessage = null;
    return retry.signal;
  }
  return undefined;
}

async function handleTerminalContractInfraFailure(
  ctx: MonitorLoopContext,
  probe: WorkerSignalProbeResult,
): Promise<WorkerSignal | undefined> {
  console.warn(
    `[run-monitor] run ${ctx.runId.slice(0, 8)} — ${probe.message.replace(/\n/g, ' | ')}`,
  );
  updateRunStep(ctx.runId, 'monitor', {
    detail: `Terminal contract infrastructure unavailable: ${probe.message.slice(0, 1000)}`,
  });
  const actionId = await createMonitorDecision(
    ctx,
    ctx.runId,
    'interactive_handoff',
    `Completion is blocked by Farmslot slot infrastructure, not worker artifacts. Do not ask the worker to retry.\n\n${probe.message}`,
  );
  if (actionId === 'abort') return undefined;
  const retry = await probeWorkerSignalForRun(ctx.runId, ctx.slotId, currentMonitorContext(ctx));
  return retry.ok ? retry.signal : undefined;
}

// Helper: check SIGNAL.json directly via slot read (fallback when push fails)
export async function checkSignalFile(ctx: MonitorLoopContext): Promise<WorkerSignal | undefined> {
  ctx.signalUnreadable = false;
  try {
    const signalJsonPath = await resolveSignalJsonPathForRun(
      ctx.initialRun,
      ctx.slotId,
      currentMonitorContext(ctx),
    );
    if (!signalJsonPath) {
      if (!ctx.warnedNoSignalPath) {
        console.warn(
          `[run-monitor] no SIGNAL.json path resolved for run ${ctx.runId.slice(0, 8)}; relying on agent-liveness polling only`,
        );
        ctx.warnedNoSignalPath = true;
      }
      return undefined;
    }
    const probe = await probeWorkerSignalForRun(ctx.runId, ctx.slotId, currentMonitorContext(ctx));
    ctx.signalUnreadable = probe.code === 'unreadable';
    ctx.latestSignal = probe.ok || probe.code === 'non_terminal' ? probe.signal : undefined;
    const latestRun = getRun(ctx.runId);
    if (
      !ctx.latestSignal &&
      latestRun?.waitingForOperator &&
      !isLightweightInteractiveDevRun(latestRun)
    ) {
      recordOperatorWait(ctx, false);
    }
    if (!probe.ok && probe.code === 'artifact_contract') {
      return await handleArtifactContractRejection(ctx, probe);
    }
    if (!probe.ok && probe.code === 'terminal_contract_infrastructure') {
      return await handleTerminalContractInfraFailure(ctx, probe);
    }
    if (probe.ok) ctx.lastArtifactContractMessage = null;
    return probe.ok ? probe.signal : undefined;
  } catch (err) {
    ctx.signalUnreadable = true;
    ctx.latestSignal = undefined;
    recordOperatorWait(ctx, false);
    console.warn(
      `[run-monitor] failed to read SIGNAL.json for run ${ctx.runId.slice(0, 8)}: ${(err as Error).message}`,
    );
  }
  return undefined;
}
