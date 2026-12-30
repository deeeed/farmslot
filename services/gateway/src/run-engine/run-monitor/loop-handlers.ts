// Phase and event handlers for the run-monitor polling loop.
import {
  Events,
  type MonitorViolation,
  PipelineSteps,
  type Run,
  type WorkerSignal,
} from '@farmslot/protocol';

import { reportGatewayWarning } from '../../chat/copilot-observer.js';
import { loadSlotVars } from '../../core/config.js';
import { hostEgressBlocker } from '../../fleet/egress-gate.js';
import { getCachedFleet } from '../../fleet/state.js';
import { isArtifactOnlyRun } from '../../run-completion/orchestrator.js';
import { runnerTmuxNudgeUnsupportedDescription } from '../../runners/registry.js';
import { getRun, updateRun, updateRunStep } from '../../runs/store.js';
import { workerQuestionHandoffDescription } from '../worker-question.js';

import { waitForMonitorDecision } from './decisions.js';
import { holdForHostLoss, HOST_LOSS_EXPIRED } from './host-loss.js';
import { workerQuestionProbe } from './liveness.js';
import {
  createMonitorDecision,
  createRunnerUnavailableDecision,
  currentMonitorContext,
  deliverRunnerResume,
  holdIfMissingSignal,
  type MonitorLoopContext,
  observeUntilRunnerAvailable,
} from './loop-context.js';
import { checkSignalFile, recordOperatorWait } from './loop-signals.js';
import { sendNudge, shouldSkipMonitorNudge } from './nudges.js';
import { broadcastMonitorEvent, launchCommandForRun, workerNudgesSupported } from './runtime.js';
import { shouldHoldForInteractivePrComplete } from './signal-freshness.js';
import { persistMonitorWindowStart } from './state-persistence.js';
import {
  type AgentLiveStatus,
  inactivityStartMs,
  INTERACTIVE_HANDOFF_DESCRIPTION,
  type MonitorResult,
} from './types.js';

export function makeMonitorResult(
  ctx: MonitorLoopContext,
  exitReason: MonitorResult['exitReason'],
  workerSignal?: WorkerSignal,
): MonitorResult {
  return workerSignal
    ? {
        pollCount: ctx.pollCount,
        exitReason,
        violations: ctx.allViolations,
        snapshots: ctx.snapshots,
        workerSignal,
      }
    : {
        pollCount: ctx.pollCount,
        exitReason,
        violations: ctx.allViolations,
        snapshots: ctx.snapshots,
      };
}

/**
 * Nobody answers a blind trial's handoff, so a worker confirmed gone without a terminal signal
 * fails the run, even where the project lets a worker finish without one: a trial has no first
 * output to judge then. `idle` is as final as `no-tmux`: the runner process has exited, so no nudge can
 * reach it (a live but silent worker reads `working` and ends in `handleStallViolation`). A
 * signal that could not be read is no proof of a missing one: `recheck` on the next poll.
 */
function blindWorkerLoss(
  ctx: MonitorLoopContext,
  run: Run,
  status: 'idle' | 'no-tmux',
  resumeExpired: boolean,
): MonitorResult | 'recheck' | null {
  if (!run.engineState?.evalExperiment?.blind) return null;
  if (ctx.signalUnreadable && !resumeExpired) return 'recheck';
  const failureReason = resumeExpired
    ? HOST_LOSS_EXPIRED
    : `Blind trial worker exited without a terminal signal (${status})`;
  console.log(`[run-monitor] run ${ctx.runId.slice(0, 8)} — ${failureReason}; failing the run`);
  return { ...makeMonitorResult(ctx, 'error'), failureReason };
}

/** Immediate startup checks — worker may have finished while gateway was down. */
export async function runStartupCheck(ctx: MonitorLoopContext): Promise<MonitorResult | null> {
  const existingSignal = await checkSignalFile(ctx);
  if (existingSignal) {
    console.log(
      `[run-monitor] run ${ctx.runId.slice(0, 8)} — found existing signal on start: ${existingSignal.status}`,
    );
    return makeMonitorResult(ctx, 'worker-done', existingSignal);
  }
  let monitorCtx = currentMonitorContext(ctx);
  let startupAgent = await observeUntilRunnerAvailable(ctx, () =>
    ctx.observeWorker(
      ctx.slotId,
      ctx.initialRun.metrics.runner,
      ctx.runId,
      monitorCtx?.role,
      monitorCtx?.id,
    ),
  );
  if (startupAgent !== 'working' && startupAgent !== 'aborted') {
    recordOperatorWait(ctx, false);
    monitorCtx = currentMonitorContext(ctx);
    startupAgent = await observeUntilRunnerAvailable(ctx, () =>
      ctx.waitForWorker(
        ctx.slotId,
        ctx.initialRun.metrics.runner,
        10_000,
        ctx.runId,
        monitorCtx?.role,
        monitorCtx?.id,
      ),
    );
  }
  if (startupAgent === 'aborted') return makeMonitorResult(ctx, 'aborted');
  if (startupAgent === 'idle' || startupAgent === 'no-tmux') {
    // The worker can write its signal while the startup/liveness probes await.
    const terminalSignal = await checkSignalFile(ctx);
    if (terminalSignal) return makeMonitorResult(ctx, 'worker-done', terminalSignal);
    console.log(
      `[run-monitor] run ${ctx.runId.slice(0, 8)} — worker already done on start (agent=${startupAgent})`,
    );
    const hostLoss = await holdForHostLoss(ctx, ctx.initialRun);
    if (hostLoss === 'held') return null;
    const loss = blindWorkerLoss(ctx, ctx.initialRun, startupAgent, hostLoss === 'expired');
    if (loss === 'recheck') return null;
    if (loss) return loss;
    // A host that stopped under its worker is no sign that the task finished.
    const hold = hostLoss === 'operator' || holdIfMissingSignal(ctx, ctx.initialRun);
    if (hold) {
      const actionId = await createMonitorDecision(
        ctx,
        ctx.runId,
        'interactive_handoff',
        INTERACTIVE_HANDOFF_DESCRIPTION,
      );
      if (actionId === 'abort') return makeMonitorResult(ctx, 'aborted');
      const postDecisionSignal = await checkSignalFile(ctx);
      if (postDecisionSignal) return makeMonitorResult(ctx, 'worker-done', postDecisionSignal);
    }
    if (!hold) {
      return makeMonitorResult(ctx, 'worker-done');
    }
  }
  recordOperatorWait(ctx, startupAgent === 'working');
  return null;
}

export type IdleWorkerOutcome =
  | { kind: 'return'; result: MonitorResult }
  | { kind: 'next-poll' }
  | { kind: 'recovered'; status: AgentLiveStatus };

/** Confirm an idle/missing worker after a brief grace window and route handoff or completion. */
export async function handleIdleOrExitedWorker(
  ctx: MonitorLoopContext,
  currentRun: Run,
  agentStatus: AgentLiveStatus,
): Promise<IdleWorkerOutcome> {
  recordOperatorWait(ctx, false);
  const recoveredContext = currentMonitorContext(ctx);
  const recoveredStatus = await observeUntilRunnerAvailable(ctx, () =>
    ctx.waitForWorker(
      ctx.slotId,
      ctx.initialRun.metrics.runner,
      5_000,
      ctx.runId,
      recoveredContext?.role,
      recoveredContext?.id,
    ),
  );
  if (recoveredStatus === 'aborted') {
    return { kind: 'return', result: makeMonitorResult(ctx, 'aborted') };
  }
  if (recoveredStatus !== 'idle' && recoveredStatus !== 'no-tmux') {
    console.log(`[run-monitor] run ${ctx.runId.slice(0, 8)} — transient idle recovered to working`);
    return { kind: 'recovered', status: recoveredStatus };
  }
  // Re-read completion after confirming exit; the earlier read predates that probe.
  const terminalSignal = await checkSignalFile(ctx);
  if (terminalSignal) {
    return { kind: 'return', result: makeMonitorResult(ctx, 'worker-done', terminalSignal) };
  }
  console.log(
    `[run-monitor] run ${ctx.runId.slice(0, 8)} — worker done (agent=${agentStatus}, confirmed=${recoveredStatus})`,
  );
  const hostLoss = await holdForHostLoss(ctx, currentRun);
  if (hostLoss === 'held') return { kind: 'next-poll' };
  const loss = blindWorkerLoss(ctx, currentRun, recoveredStatus, hostLoss === 'expired');
  if (loss === 'recheck') return { kind: 'next-poll' };
  if (loss) return { kind: 'return', result: loss };
  if (hostLoss === 'operator' || holdIfMissingSignal(ctx, currentRun)) {
    ctx.snapshots.push({ timestamp: new Date().toISOString(), trigger: 'decision' });
    const actionId = await createMonitorDecision(
      ctx,
      ctx.runId,
      'interactive_handoff',
      INTERACTIVE_HANDOFF_DESCRIPTION,
    );
    if (actionId === 'abort') {
      return { kind: 'return', result: makeMonitorResult(ctx, 'aborted') };
    }
    const postDecisionSignal = await checkSignalFile(ctx);
    if (postDecisionSignal) {
      return { kind: 'return', result: makeMonitorResult(ctx, 'worker-done', postDecisionSignal) };
    }
    return { kind: 'next-poll' };
  }
  return { kind: 'return', result: makeMonitorResult(ctx, 'worker-done') };
}

export type QuestionHandoffOutcome =
  | { kind: 'return'; result: MonitorResult }
  | { kind: 'next-poll' }
  | { kind: 'none' };

/** Handle an open worker question or adopt a pending question handoff across restart. */
export async function handlePendingOrOpenWorkerQuestion(
  ctx: MonitorLoopContext,
): Promise<QuestionHandoffOutcome> {
  const pendingQuestion = getRun(ctx.runId)?.decisions.find(
    (decision) =>
      !decision.resolvedAt &&
      decision.type === 'monitor_interactive_handoff' &&
      decision.context?.workerQuestion === true,
  );
  const openQuestion =
    ctx.state.openQuestion && ctx.state.openQuestion.polls >= 2
      ? ctx.state.openQuestion.text
      : undefined;
  if (!pendingQuestion && openQuestion === undefined) return { kind: 'none' };

  console.log(
    `[run-monitor] run ${ctx.runId.slice(0, 8)} — worker question open; ${pendingQuestion ? 'adopting its pending handoff' : 'handing off to the operator'}`,
  );
  const question = workerQuestionProbe(
    ctx.runId,
    ctx.slotId,
    ctx.config.pollIntervalMs,
    ctx.observeQuestion,
  );
  let actionId: string;
  if (pendingQuestion) {
    actionId = await waitForMonitorDecision(ctx.runId, pendingQuestion, ctx.generation, question);
  } else {
    ctx.snapshots.push({ timestamp: new Date().toISOString(), trigger: 'decision' });
    actionId = await createMonitorDecision(
      ctx,
      ctx.runId,
      'interactive_handoff',
      workerQuestionHandoffDescription(openQuestion ?? ''),
      undefined,
      question,
    );
  }
  ctx.state.openQuestion = undefined;
  if (actionId === 'abort') {
    return { kind: 'return', result: makeMonitorResult(ctx, 'aborted') };
  }
  const postDecisionSignal = await checkSignalFile(ctx);
  if (postDecisionSignal) {
    return { kind: 'return', result: makeMonitorResult(ctx, 'worker-done', postDecisionSignal) };
  }
  // Time spent waiting on the answer is not worker inactivity.
  ctx.state.operatorResumedAt = Date.now();
  return { kind: 'next-poll' };
}

async function handleInteractivePrCompleteViolation(
  ctx: MonitorLoopContext,
  v: MonitorViolation,
): Promise<MonitorResult | null> {
  console.log(
    `[run-monitor] run ${ctx.runId.slice(0, 8)} — interactive PR-complete handoff (${v.type}), blocking instead of nudging`,
  );
  ctx.snapshots.push({ timestamp: new Date().toISOString(), trigger: 'decision' });
  const actionId = await createMonitorDecision(
    ctx,
    ctx.runId,
    'interactive_handoff',
    `${INTERACTIVE_HANDOFF_DESCRIPTION}\n\nMonitor note: ${v.message}`,
  );
  if (actionId === 'abort') return makeMonitorResult(ctx, 'aborted');
  const postDecisionSignal = await checkSignalFile(ctx);
  if (postDecisionSignal) return makeMonitorResult(ctx, 'worker-done', postDecisionSignal);
  return null;
}

/**
 * A worker on a host without outbound network is stalled by the host: a nudge would only start a
 * turn whose API calls fail, and would disqualify a trial. Records the hold once per outage.
 */
function heldForHostEgress(ctx: MonitorLoopContext, v: MonitorViolation): boolean {
  const machine = getCachedFleet()?.slots.find((slot) => slot.slot === ctx.slotId)?.machine;
  const reason = machine ? hostEgressBlocker(machine) : null;
  const first = reason !== null && !ctx.heldForHostEgress;
  ctx.heldForHostEgress = reason !== null;
  if (first) {
    const warning = `Run ${ctx.runId.slice(0, 8)} on ${ctx.slotId}: ${v.type} nudge held, ${reason}`;
    reportGatewayWarning('run.host-egress', warning);
    const step = getRun(ctx.runId)?.steps.find(({ name }) => name === PipelineSteps.MONITOR);
    if (step)
      updateRunStep(ctx.runId, PipelineSteps.MONITOR, {
        outputs: { ...step.outputs, hostEgressWarning: `${v.timestamp} ${warning}` },
      });
    broadcastMonitorEvent(Events.RUN_UPDATED, { run: getRun(ctx.runId) });
  }
  return reason !== null;
}

async function handleStallViolation(
  ctx: MonitorLoopContext,
  v: MonitorViolation,
  agentStatus: AgentLiveStatus,
): Promise<MonitorResult | null> {
  const latestRun = getRun(ctx.runId);
  if (!latestRun) return makeMonitorResult(ctx, 'error');

  if (shouldHoldForInteractivePrComplete(latestRun)) {
    return handleInteractivePrCompleteViolation(ctx, v);
  }
  if (shouldSkipMonitorNudge(latestRun, v, agentStatus)) {
    console.log(
      `[run-monitor] run ${ctx.runId.slice(0, 8)} — skipping ${v.type} nudge (human gate or live worker)`,
    );
    return null;
  }
  // Before the nudge budget: an outage must not end a trial or raise a max-nudges card either.
  if (heldForHostEgress(ctx, v)) return null;
  if (
    latestRun.engineState?.evalExperiment?.blind &&
    isArtifactOnlyRun(latestRun) &&
    (latestRun.metrics.nudgeCount >= ctx.config.maxNudges ||
      !(await workerNudgesSupported(latestRun, ctx.slotId)))
  ) {
    // No operator answers a blind trial's decision: an idle worker that
    // nudges cannot move ends the trial as its blocked, measured output.
    const reason = `Blind trial worker went ${v.type} without a terminal mark and no nudge can move it: ${v.message}`;
    console.log(`[run-monitor] run ${ctx.runId.slice(0, 8)} — ${reason}`);
    return makeMonitorResult(ctx, 'worker-done', {
      status: 'blocked',
      outcome: 'partial',
      disposition: 'blocked',
      reason,
      timestamp: new Date().toISOString(),
    });
  }
  if (latestRun.metrics.nudgeCount >= ctx.config.maxNudges) {
    console.log(
      `[run-monitor] run ${ctx.runId.slice(0, 8)} — max nudges (${ctx.config.maxNudges}), creating decision`,
    );
    ctx.snapshots.push({ timestamp: new Date().toISOString(), trigger: 'decision' });
    const actionId = await createMonitorDecision(
      ctx,
      ctx.runId,
      'max_nudges',
      `Worker exceeded ${ctx.config.maxNudges} nudges — may need manual intervention`,
    );
    if (actionId === 'abort') return makeMonitorResult(ctx, 'aborted');
    // "continue" — reset nudge count and resume
    updateRun(ctx.runId, { metrics: { ...latestRun.metrics, nudgeCount: 0 } });
    return null;
  }
  if (await workerNudgesSupported(latestRun, ctx.slotId)) {
    const nudgeContext = currentMonitorContext(ctx);
    if (await sendNudge(ctx.runId, ctx.slotId, v, nudgeContext?.role, nudgeContext?.id)) {
      ctx.snapshots.push({ timestamp: new Date().toISOString(), trigger: 'nudge' });
    }
    return null;
  }
  const description = runnerTmuxNudgeUnsupportedDescription(
    latestRun.metrics.runner,
    launchCommandForRun(latestRun),
    v.type,
    await loadSlotVars(ctx.slotId),
  );
  console.log(
    `[run-monitor] run ${ctx.runId.slice(0, 8)} — ${description}; escalating to decision`,
  );
  ctx.snapshots.push({ timestamp: new Date().toISOString(), trigger: 'decision' });
  const actionId = await createMonitorDecision(ctx, ctx.runId, 'runner_waiting', description);
  if (actionId === 'abort') return makeMonitorResult(ctx, 'aborted');
  return null;
}

/** Broadcast, record, and route a single monitor violation. */
export async function handleSingleViolation(
  ctx: MonitorLoopContext,
  v: MonitorViolation,
  agentStatus: AgentLiveStatus,
): Promise<MonitorResult | null> {
  broadcastMonitorEvent(Events.MONITOR_VIOLATION, { violation: v });
  ctx.allViolations.push({ type: v.type, message: v.message, timestamp: v.timestamp });
  ctx.snapshots.push({
    timestamp: v.timestamp,
    trigger: 'violation',
    violation: { type: v.type, message: v.message },
  });

  if (v.type === 'error') {
    console.log(
      `[run-monitor] run ${ctx.runId.slice(0, 8)} — runner unavailable; blocking instead of nudging: ${v.message}`,
    );
    ctx.snapshots.push({ timestamp: new Date().toISOString(), trigger: 'decision' });
    const actionId = await createRunnerUnavailableDecision(ctx, v.message);
    if (actionId === 'abort') return makeMonitorResult(ctx, 'aborted');
    // Same as the observed-failure path: Continue has to reach the worker.
    const failedAt = Date.parse(v.timestamp);
    await deliverRunnerResume(ctx, v.message, Number.isFinite(failedAt) ? failedAt : undefined);
    return null;
  }

  if (v.type === 'stuck' || v.type === 'idle' || v.type === 'waiting') {
    return handleStallViolation(ctx, v, agentStatus);
  }
  return null;
}

/** Check total execution timeout (requires both elapsed > totalTimeoutMs and stuck inactivity). */
export async function handleTotalTimeout(
  ctx: MonitorLoopContext,
  waitingForOperator: boolean,
): Promise<MonitorResult | null> {
  const elapsed = Date.now() - ctx.state.startedAt - ctx.state.operatorWaitMs - ctx.gateWait.ms;
  if (
    waitingForOperator ||
    elapsed <= ctx.config.totalTimeoutMs ||
    Date.now() - inactivityStartMs(ctx.state) <= ctx.config.stuckTimeoutMs
  ) {
    return null;
  }

  console.log(
    `[run-monitor] run ${ctx.runId.slice(0, 8)} — total timeout (${ctx.config.totalTimeoutMs / 60000}min)`,
  );
  ctx.snapshots.push({ timestamp: new Date().toISOString(), trigger: 'decision' });
  const timeoutRun = getRun(ctx.runId);
  if (timeoutRun && holdIfMissingSignal(ctx, timeoutRun)) {
    const actionId = await createMonitorDecision(
      ctx,
      ctx.runId,
      'interactive_handoff',
      `${INTERACTIVE_HANDOFF_DESCRIPTION}\n\nMonitor note: exceeded ${ctx.config.totalTimeoutMs / 60000} minute timeout.`,
    );
    if (actionId === 'abort') return makeMonitorResult(ctx, 'aborted');
    const postDecisionSignal = await checkSignalFile(ctx);
    if (postDecisionSignal) return makeMonitorResult(ctx, 'worker-done', postDecisionSignal);
    // Avoid immediately reopening the same timeout decision if the operator resolved the
    // handoff but the signal read races with a file write/delete.
    ctx.state.startedAt = Date.now();
    ctx.gateWait.ms = 0;
    persistMonitorWindowStart(ctx.runId, ctx.state.startedAt);
    return null;
  }

  const actionId = await createMonitorDecision(
    ctx,
    ctx.runId,
    'timeout',
    `Run exceeded ${ctx.config.totalTimeoutMs / 60000} minute timeout`,
  );
  if (actionId === 'abort') return makeMonitorResult(ctx, 'aborted');
  // "continue" — extend by another full timeout period
  ctx.state.startedAt = Date.now();
  ctx.gateWait.ms = 0;
  persistMonitorWindowStart(ctx.runId, ctx.state.startedAt);
  return null;
}
