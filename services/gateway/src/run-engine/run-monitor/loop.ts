// Main per-run monitoring orchestrator: startup check, polling loop, and teardown.
import { Events } from '@farmslot/protocol';

import { getRun, updateRun } from '../../runs/store.js';
import { loadTerminalContractForRun } from '../../tasks/worker-terminal-contract.js';

import { runBudgetGuardPollStep } from './budget-guard.js';
import { loadMonitorConfig } from './config.js';
import { restoreHostLossWait, unobservedHostLossExpiry } from './host-loss.js';
import {
  armSignalPromise,
  createMonitorLoopContext,
  currentMonitorContext,
  type MonitorLoopContext,
  type MonitorObservations,
  observeUntilRunnerAvailable,
} from './loop-context.js';
import {
  handleIdleOrExitedWorker,
  handlePendingOrOpenWorkerQuestion,
  handleSingleViolation,
  handleTotalTimeout,
  makeMonitorResult,
  runStartupCheck,
} from './loop-handlers.js';
import {
  checkSignalFile,
  recordOperatorWait,
  subscribeToMonitorPushSignals,
} from './loop-signals.js';
import { broadcastMonitorEvent } from './runtime.js';
import {
  buildInitialMonitorState,
  persistMonitorStateSnapshot,
  recoverInterruptedGateWait,
} from './state-persistence.js';
import { type MonitorResult, sleep } from './types.js';

async function checkDirectSignalOnPoll(ctx: MonitorLoopContext): Promise<MonitorResult | null> {
  const directSignal = await checkSignalFile(ctx);
  if (!directSignal) return null;
  // Push handler is wired (signalHandler subscribed at start). The first poll
  // can legitimately catch a signal that was written during the brief watcher
  // setup window before chokidar attached. Subsequent polls catching a signal
  // means the watcher dropped a real event — that's the alert-worthy case.
  if (ctx.pollCount > 1) {
    console.warn(
      `[run-monitor] run ${ctx.runId.slice(0, 8)} — watcher missed SIGNAL.json (caught by poll ${ctx.pollCount} after ${(ctx.pollCount * ctx.config.pollIntervalMs) / 1000}s): ${directSignal.status}`,
    );
  } else {
    console.log(
      `[run-monitor] run ${ctx.runId.slice(0, 8)} — found signal via first poll (likely watcher startup race): ${directSignal.status}`,
    );
  }
  return makeMonitorResult(ctx, 'worker-done', directSignal);
}

async function runPollIteration(ctx: MonitorLoopContext): Promise<MonitorResult | null> {
  // Race: poll interval vs push signal vs abort
  await Promise.race([sleep(ctx.config.pollIntervalMs, ctx.signal), ctx.signalPromise]).catch(
    (err) => {
      if (!ctx.signal.aborted) throw err;
    },
  );
  if (ctx.signal.aborted) return null;

  // Push events are wake-ups, never completion authority. Re-read the
  // durable signal and run the artifact contract before accepting it.
  if (ctx.pushedTerminalSignal) {
    ctx.pushedTerminalSignal = false;
    const pushedSignal = await checkSignalFile(ctx);
    if (pushedSignal) return makeMonitorResult(ctx, 'worker-done', pushedSignal);
    // The one-shot promise was consumed by this rejected candidate. Re-arm
    // it so a later ./mark completion can wake the monitor.
    armSignalPromise(ctx);
  }

  ctx.pollCount++;

  // Check SIGNAL.json directly (fallback for when task-watcher push fails)
  const directResult = await checkDirectSignalOnPoll(ctx);
  if (directResult) return directResult;

  const currentRun = getRun(ctx.runId);
  if (!currentRun || currentRun.status === 'cancelled') {
    return makeMonitorResult(ctx, 'cancelled');
  }

  // 1. Confirm the owned worker is idle, including any native background work.
  const liveContext = currentMonitorContext(ctx);
  let agentStatus = await observeUntilRunnerAvailable(ctx, () =>
    ctx.observeWorker(
      ctx.slotId,
      ctx.initialRun.metrics.runner,
      ctx.runId,
      liveContext?.role,
      liveContext?.id,
    ),
  );
  if (agentStatus === 'aborted') return makeMonitorResult(ctx, 'aborted');
  if (agentStatus === 'idle' || agentStatus === 'no-tmux') {
    const idleOutcome = await handleIdleOrExitedWorker(ctx, currentRun, agentStatus);
    if (idleOutcome.kind === 'return') return idleOutcome.result;
    if (idleOutcome.kind === 'next-poll') return null;
    agentStatus = idleOutcome.status;
  }

  if (ctx.signal.aborted) return null;
  if (agentStatus === 'unknown') {
    const failureReason = unobservedHostLossExpiry(ctx);
    if (failureReason) return { ...makeMonitorResult(ctx, 'error'), failureReason };
  }
  const waitingForOperator = recordOperatorWait(ctx, agentStatus === 'working');

  // 2. Capture pane + detect violations
  const violationContext = currentMonitorContext(ctx);
  const violations = waitingForOperator
    ? []
    : await ctx.observeViolations(
        ctx.runId,
        ctx.slotId,
        ctx.state,
        ctx.config,
        violationContext?.role,
        violationContext?.id,
      );

  if (ctx.signal.aborted) return null;

  // 2a. An open worker question waits for a person: hand it to the operator.
  if (waitingForOperator) ctx.state.openQuestion = undefined;
  const questionOutcome = await handlePendingOrOpenWorkerQuestion(ctx);
  if (questionOutcome.kind === 'return') return questionOutcome.result;
  if (questionOutcome.kind === 'next-poll') return null;

  // 2b. Soft budget: sample every poll until warned or settled.
  await runBudgetGuardPollStep({
    runId: ctx.runId,
    slotId: ctx.slotId,
    generation: ctx.generation,
    config: ctx.config,
    state: ctx.state,
    agentStatus,
    allViolations: ctx.allViolations,
    snapshots: ctx.snapshots,
  });

  // 3. Handle violations
  for (const v of violations) {
    const result = await handleSingleViolation(ctx, v, agentStatus);
    if (result) return result;
  }

  // 4. Persist monitor state to Run (survives gateway restart)
  persistMonitorStateSnapshot(ctx.runId, ctx.generation, ctx.state, ctx.gateWait.ms);

  // 5. Check total timeout. Elapsed time alone never stops a progressing worker:
  // it times out once it also has no structured activity for the stuck window.
  return handleTotalTimeout(ctx, waitingForOperator);
}

function clearProjectedOperatorWait(ctx: MonitorLoopContext): void {
  const current = getRun(ctx.runId);
  // A replacement monitor may own the same attempt at the same generation.
  // Clear only the exact projection this instance published.
  if (
    ctx.projectedWait &&
    current?.waitingForOperator === ctx.projectedWait &&
    (current.engineState?.generation ?? 0) === ctx.generation
  ) {
    updateRun(ctx.runId, { waitingForOperator: undefined });
    broadcastMonitorEvent(Events.RUN_UPDATED, { run: getRun(ctx.runId) });
  }
}

export async function monitorRun(
  runId: string,
  slotId: string,
  signal: AbortSignal,
  observations: MonitorObservations = {},
): Promise<MonitorResult> {
  const run = getRun(runId);
  if (!run) throw new Error(`Run not found: ${runId}`);

  const config = await loadMonitorConfig(run.project, run.flowType);
  const terminalContract = await loadTerminalContractForRun(run, slotId);
  const now = Date.now();

  // Restore from persisted state if available (gateway restart recovery)
  const persisted = run.monitorState;
  const gateWaitMs = await recoverInterruptedGateWait(runId, persisted);
  const state = buildInitialMonitorState(persisted, now);

  // Also restore nudge count from persisted state
  if (persisted && persisted.nudgeCount > run.metrics.nudgeCount) {
    updateRun(runId, { metrics: { ...run.metrics, nudgeCount: persisted.nudgeCount } });
  }

  const ctx = createMonitorLoopContext({
    runId,
    slotId,
    signal,
    initialRun: run,
    config,
    terminalContract,
    state,
    gateWaitMs,
    observations,
  });
  restoreHostLossWait(ctx);
  const unsubSignal = subscribeToMonitorPushSignals(ctx);

  console.log(
    `[run-monitor] started for run ${runId.slice(0, 8)} slot=${slotId} poll=${config.pollIntervalMs / 60000}min${persisted ? ' (recovered)' : ''}`,
  );

  try {
    const startupResult = await runStartupCheck(ctx);
    if (startupResult) return startupResult;

    while (!signal.aborted) {
      const iterationResult = await runPollIteration(ctx);
      if (iterationResult) return iterationResult;
    }

    return makeMonitorResult(ctx, 'cancelled');
  } finally {
    unsubSignal();
    clearProjectedOperatorWait(ctx);
  }
}
