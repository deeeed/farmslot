// Nudge eligibility policies, message builders, stuck nudges, and one-shot worker instructions.
import {
  type AgentRole,
  detectNativeSnapshotContextTooLarge,
  Events,
  FLOW_STEPS,
  MONITOR_CONTEXT_TOO_LARGE_DECISION_TYPE,
  type MonitorViolation,
  PipelineSteps,
} from '@farmslot/protocol';

import { resolveAgentTarget, selectAgentContext } from '../../agents/contexts.js';
import { loadSlotVars } from '../../core/config.js';
import { isMaxNudgesDecision } from '../../evals/trial-comparison-eligibility.js';
import {
  readNativeWorkerSnapshot,
  sendNativeWorkerInstruction,
} from '../../runners/native/worker-control.js';
import {
  classifyMonitorProgress,
  shouldDeliverStuckNudge,
} from '../../runners/observability-progress.js';
import {
  detectRunnerLaunchBlocker,
  readRunnerActivityFromObservability,
  readRunnerBackgroundWorkState,
  readRunnerTurnState,
  sendRunnerInstructionSafely,
  sendRunnerInstructionWithOutcome,
} from '../../runners/registry.js';
import {
  resolveRunRetainedSessionBinding,
  retainedSessionSendOption,
} from '../../runners/session-process.js';
import { getRun, persistRunNow, updateRun } from '../../runs/store.js';
import { buildUsageBudgetNudgeMessage } from '../flow-usage-budget.js';

import { broadcastMonitorEvent, workerNudgesSupported } from './runtime.js';
import type {
  AgentLiveStatus,
  ArtifactContractNotice,
  ArtifactTerminalCommand,
  MonitorNudgeRunView,
  WorkerInstructionDelivery,
} from './types.js';

export function monitorRunnerBlockerViolation(options: {
  paneContent: string;
  runner?: string | null;
  slotId: string;
  role?: AgentRole;
  contextId?: string;
  timestamp?: string;
}): MonitorViolation | null {
  const blocker = detectRunnerLaunchBlocker(options.paneContent, options.runner);
  if (blocker?.kind !== 'usage-limit' && blocker?.kind !== 'auth-required') return null;
  return {
    slotId: options.slotId,
    role: options.role,
    contextId: options.contextId,
    type: 'error',
    message: blocker.summary,
    nudgeSent: null,
    timestamp: options.timestamp ?? new Date().toISOString(),
  };
}

/** True when the run is blocked on operator publication / human-gate approval. */
export function runHasOpenHumanGate(
  run: Pick<MonitorNudgeRunView, 'steps' | 'decisions' | 'status'>,
): boolean {
  const humanGateStep = run.steps?.find((step) => step.name === PipelineSteps.HUMAN_GATE);
  if (humanGateStep?.status === 'running') return true;
  if (run.status !== 'blocked') return false;
  return (
    run.decisions?.some(
      (decision) => decision.type === 'engine_human_gate' && !decision.resolvedAt,
    ) ?? false
  );
}

export function shouldSkipMonitorNudge(
  run: MonitorNudgeRunView,
  violation: Pick<MonitorViolation, 'type'>,
  agentStatus: AgentLiveStatus,
): boolean {
  if (runHasOpenHumanGate(run) || agentStatus === 'unknown') return true;
  if (
    run.decisions?.some(
      (decision) =>
        decision.type === MONITOR_CONTEXT_TOO_LARGE_DECISION_TYPE && !decision.resolvedAt,
    )
  ) {
    return true;
  }

  const flowHasHumanGate = FLOW_STEPS[run.flowType]?.includes(PipelineSteps.HUMAN_GATE) ?? false;
  if (
    flowHasHumanGate &&
    (violation.type === 'waiting' || violation.type === 'idle') &&
    agentStatus === 'working'
  ) {
    return true;
  }

  return false;
}

export function buildNudgeMessage(violation: MonitorViolation): string {
  switch (violation.type) {
    case 'stuck':
      return '[Orchestrator] You appear stuck. Report your current status in TASK.md and continue from where you left off.';
    case 'idle':
      return '[Orchestrator] You appear idle. Report current status in TASK.md.';
    case 'waiting':
      return '[Orchestrator] Continue without waiting. Follow TASK.md exactly.';
    case 'budget':
      return buildUsageBudgetNudgeMessage(violation.message);
    case 'error':
      // The operator cleared the runner failure. The pane still holds the turn
      // that died, so say what to do with it rather than just "continue".
      return '[Orchestrator] The runner is available again. Continue the current task from where it stopped, per TASK.md; do not start over.';
    default:
      return '[Orchestrator] Continue working on the current task.';
  }
}

/** What the artifact-contract card says about the notice it sent the worker. */
export function artifactContractNoticeText(
  notice: ArtifactContractNotice,
  terminalCommand: ArtifactTerminalCommand,
): string {
  switch (notice) {
    case 'confirmed':
      return 'The worker was notified.';
    case 'attempted':
    case 'queued':
      return 'The notice may not have reached the worker yet: check the worker before sending it again.';
    case 'no-worker':
      return 'This scripted run has no worker to notify.';
    case 'not-attempted':
      return `The worker was not notified: tell it to fix the problem below and run ./mark ${terminalCommand} again.`;
  }
}

/** Sends the nudge; false only when the host certainly does not hold it. */
async function deliverNativeMonitorNudge(
  input: Parameters<typeof sendNativeWorkerInstruction>[0],
): Promise<boolean> {
  let commandId: string | undefined;
  try {
    const result = await sendNativeWorkerInstruction({
      ...input,
      onSend: (id) => {
        commandId = id;
      },
    });
    // Every other result means the host holds the text and delivers it without another send, so
    // waiting for a later `confirmed` would lose the count once the worker moves on.
    return result !== 'not-attempted';
  } catch (error) {
    if (!commandId) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(
      `[run-monitor] run ${input.runId.slice(0, 8)} — nudge send reply lost, checking the host: ${reason}`,
    );
    // The reply was lost or the host refused. Only its receipt list tells them apart; when that
    // cannot be read either, count the nudge: the worker may have it.
    const commands = await readNativeWorkerSnapshot(input.runId, input.role, input.contextId).then(
      (snapshot) => snapshot.commands,
      () => undefined,
    );
    return commands?.some((command) => command.commandId === commandId) ?? true;
  }
}

async function sendNativeMonitorNudge(
  runId: string,
  slotId: string,
  violation: MonitorViolation,
  nudgeMsg: string,
  currentNudgeCount: number,
  role?: AgentRole,
  contextId?: string,
): Promise<boolean> {
  const snapshot = await readNativeWorkerSnapshot(runId, role, contextId);
  if (detectNativeSnapshotContextTooLarge(snapshot)) return false;
  // Continuing after `max_nudges` restarts the count; without the round, the next key would match
  // an old receipt and count a nudge that was never sent.
  const round = getRun(runId)?.decisions.filter(isMaxNudgesDecision).length ?? 0;
  const delivered = await deliverNativeMonitorNudge({
    runId,
    slotId,
    role,
    contextId,
    key: `monitor:${violation.type}:${round}:${currentNudgeCount}`,
    text: nudgeMsg,
  });
  if (!delivered) return false;
  const latest = getRun(runId);
  if (!latest) return false;
  updateRun(runId, {
    metrics: { ...latest.metrics, nudgeCount: latest.metrics.nudgeCount + 1 },
  });
  await persistRunNow(getRun(runId)!, 'native monitor nudge');
  violation.nudgeSent = new Date().toISOString();
  broadcastMonitorEvent(Events.RUN_UPDATED, { run: getRun(runId) });
  return true;
}

export async function sendNudge(
  runId: string,
  slotId: string,
  violation: MonitorViolation,
  role?: AgentRole,
  contextId?: string,
): Promise<boolean> {
  const run = getRun(runId);
  if (!run) return false;
  if (!(await workerNudgesSupported(run, slotId))) {
    return false;
  }

  const nudgeMsg = buildNudgeMessage(violation);

  try {
    if (run.transport === 'native') {
      return await sendNativeMonitorNudge(
        runId,
        slotId,
        violation,
        nudgeMsg,
        run.metrics.nudgeCount,
        role,
        contextId,
      );
    }
    const vars = await loadSlotVars(slotId);
    const context = selectAgentContext(run, { role, contextId });
    const session = (await resolveAgentTarget(slotId, { runId, role, contextId })).target;
    if (violation.type === 'stuck' || violation.type === 'idle') {
      const runner = run.metrics.runner ?? 'claude';
      const activity = await readRunnerActivityFromObservability(vars, session, runner);
      const turnState = await readRunnerTurnState(vars, session, runner);
      const kind = classifyMonitorProgress({
        activity,
        turnState,
        backgroundWork: await readRunnerBackgroundWorkState(vars, session, runner),
      });
      if (!shouldDeliverStuckNudge(kind)) {
        console.log(
          `[run-monitor] run ${runId.slice(0, 8)} — skipping ${violation.type} nudge (${kind} runner activity)`,
        );
        return false;
      }
    }
    const retainedSession = resolveRunRetainedSessionBinding(run, context);
    const sent = await sendRunnerInstructionSafely(
      vars,
      session,
      run.metrics.runner ?? 'claude',
      nudgeMsg,
      'run-monitor',
      undefined,
      // ADR-032 Phase 3A: persist a hook-only degraded hold through the ADR-031 audit (not just a
      // console warning); broadcastMonitorEvent flips the degraded-audit flag in the UI on write failure.
      {
        recovery: { runId, emit: broadcastMonitorEvent },
        ...retainedSessionSendOption(retainedSession),
      },
    );
    if (!sent) return false;

    // Update nudge count
    const nudgeCount = run.metrics.nudgeCount + 1;
    updateRun(runId, { metrics: { ...run.metrics, nudgeCount } });
    violation.nudgeSent = new Date().toISOString();

    console.log(
      `[run-monitor] nudge #${nudgeCount} sent to run ${runId.slice(0, 8)}: ${violation.type}`,
    );
    broadcastMonitorEvent(Events.RUN_UPDATED, { run: getRun(runId) });
    return true;
  } catch (err) {
    console.error(
      `[run-monitor] nudge failed for run ${runId.slice(0, 8)}: ${(err as Error).message}`,
    );
    return false;
  }
}

/**
 * One-shot instruction into the worker pane: a usage-budget warning, the resume
 * that follows an operator clearing a runner failure, or an artifact-contract
 * notice. Does not increment metrics.nudgeCount (stuck/idle max_nudges is a
 * separate escalation budget, and a provider outage the operator fixed must not
 * burn it).
 *
 * The caller owns the exact text, the dedup key and the send channel. This used
 * to wrap every message as a usage-budget warning, which told a worker being
 * resumed after a provider outage to `mark` the current checklist item.
 *
 * Returns `confirmed` only when the instruction was accepted and submitted. Expected
 * unavailability (missing run, non-tmux-nudgeable runner) returns `not-attempted`
 * without throwing. Unexpected delivery failures propagate so callers do not stamp a
 * false nudgeSent.
 */
export async function sendOneShotWorkerInstruction(
  runId: string,
  slotId: string,
  instruction: { text: string; key: string; channel: string; acceptanceSinceMs?: number },
  role?: AgentRole,
  contextId?: string,
): Promise<WorkerInstructionDelivery> {
  const run = getRun(runId);
  if (!run) return 'not-attempted';
  if (!(await workerNudgesSupported(run, slotId))) {
    return 'not-attempted';
  }

  if (run.transport === 'native')
    return sendNativeWorkerInstruction({
      runId,
      slotId,
      role,
      contextId,
      key: instruction.key,
      text: instruction.text,
    });
  const vars = await loadSlotVars(slotId);
  const context = selectAgentContext(run, { role, contextId });
  const session = (await resolveAgentTarget(slotId, { runId, role, contextId })).target;

  const retainedSession = resolveRunRetainedSessionBinding(run, context);
  const outcome = await sendRunnerInstructionWithOutcome(
    vars,
    session,
    run.metrics.runner ?? 'claude',
    instruction.text,
    instruction.channel,
    undefined,
    {
      recovery: { runId, emit: broadcastMonitorEvent },
      acceptanceSinceMs: instruction.acceptanceSinceMs,
      ...retainedSessionSendOption(retainedSession),
    },
  );
  // A hold that never reached the composer left nothing behind, so it must not spend an
  // attempt — three of them would otherwise exhaust the budget during a hook lapse and
  // the worker would never be told. Text that landed unconfirmed is a spent attempt.
  if (outcome === 'held-untouched') {
    console.log(
      `[run-monitor] ${instruction.key} instruction held without reaching the composer for run ${runId.slice(0, 8)}`,
    );
    return 'not-attempted';
  }
  if (outcome === 'typed-unconfirmed') return 'attempted';
  console.log(
    `[run-monitor] ${instruction.key} instruction sent to run ${runId.slice(0, 8)}: ${instruction.text.slice(0, 120)}`,
  );
  broadcastMonitorEvent(Events.RUN_UPDATED, { run: getRun(runId) });
  return 'confirmed';
}
