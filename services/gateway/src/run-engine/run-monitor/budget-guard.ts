// Production budget guard orchestration, concurrency fencing, persistence, and loop integration.
import { isDeepStrictEqual } from 'node:util';

import { Events, type MonitorSnapshot, primaryRoleForFlow } from '@farmslot/protocol';

import { selectAgentContext } from '../../agents/contexts.js';
import { loadSlotVars } from '../../core/config.js';
import {
  resolveRunnerSessionForRun,
  resolveRunRetainedSessionBinding,
} from '../../runners/session-process.js';
import { getRun, persistRunNow, updateRun } from '../../runs/store.js';
import {
  advanceBudgetDelivery,
  type BudgetDeliveryState,
  budgetGuardSettled,
} from '../budget-delivery-state.js';
import { emptyBudgetUsageSampleState } from '../budget-usage-sample.js';
import { hasUsageBudget } from '../flow-usage-budget.js';

import { pollBudgetGuardStep } from './budget-guard-step.js';
import { restoreBudgetDeliveryForWindow } from './budget-state.js';
import { budgetWindowIdOf } from './config.js';
import { sendOneShotWorkerInstruction } from './nudges.js';
import { broadcastMonitorEvent } from './runtime.js';
import type {
  AgentLiveStatus,
  MonitorConfig,
  MonitorResult,
  MonitorState,
  PollBudgetGuardStepResult,
  RunBudgetGuardPoll,
} from './types.js';

const budgetNudgesInFlight = new Set<string>();

function reconcileConcurrentBudgetDelivery(
  persistedBefore: BudgetDeliveryState,
  persistedDelivery: BudgetDeliveryState,
  startingDelivery: BudgetDeliveryState,
  tick: PollBudgetGuardStepResult,
): BudgetDeliveryState {
  if (isDeepStrictEqual(persistedBefore, persistedDelivery)) return tick.delivery;
  // A replacement poll may already have spent another attempt. Retain its
  // state and apply only this poll's confirmed or newly typed delivery.
  const attemptsSpent = tick.delivery.attempts - startingDelivery.attempts;
  if (tick.nudgeSent) {
    return { ...tick.delivery, attempts: persistedDelivery.attempts };
  }
  if (attemptsSpent > 0) {
    return advanceBudgetDelivery(persistedDelivery, { kind: 'delivery-typed' });
  }
  return persistedDelivery;
}

async function persistBudgetGuardTickResult(
  params: RunBudgetGuardPoll,
  tickWindow: string | undefined,
  startingDelivery: BudgetDeliveryState,
  persistedBefore: BudgetDeliveryState,
  tick: PollBudgetGuardStepResult,
): Promise<PollBudgetGuardStepResult> {
  const current = getRun(params.runId);
  if (!current) throw new Error(`Run disappeared during budget poll: ${params.runId}`);
  const now = new Date().toISOString();
  const prev = current.monitorState;
  const retired =
    params.generation !== undefined && (current.engineState?.generation ?? 0) !== params.generation;
  // A new baseline can keep startedAt. Fence both live and retired polls by
  // the actual budget window, and never recreate cleared state from a retired poll.
  if ((prev && budgetWindowIdOf(prev) !== tickWindow) || (retired && !prev)) {
    console.warn(
      `[run-monitor] run ${params.runId.slice(0, 8)} — dropped a budget tick from a replaced accounting window`,
    );
    return tick;
  }
  const windowId = tickWindow ?? now;
  const persistedDelivery = restoreBudgetDeliveryForWindow(prev, windowId);
  const delivery = reconcileConcurrentBudgetDelivery(
    persistedBefore,
    persistedDelivery,
    startingDelivery,
    tick,
  );
  updateRun(params.runId, {
    monitorState:
      retired && prev
        ? { ...prev, budgetDelivery: delivery, budgetDeliveryWindow: windowId }
        : {
            ...prev,
            nudgeCount: current.metrics.nudgeCount,
            lastPollAt: now,
            startedAt: prev?.startedAt ?? params.monitorStartedAt ?? now,
            budgetWindowId: windowId,
            budgetDelivery: delivery,
            budgetDeliveryWindow: windowId,
            budgetUsage: tick.budgetUsage,
          },
  });
  // Flush when an attempt was actually spent. Run writes persist in the background, so
  // a crash in that window would forget the attempt and buy the pane more typed copies.
  if (delivery.attempts > persistedDelivery.attempts || tick.nudgeSent) {
    const flushed = getRun(params.runId);
    if (flushed) await persistRunNow(flushed, 'budget-nudge-attempt');
  }
  if (tick.violation) {
    broadcastMonitorEvent(Events.MONITOR_VIOLATION, { violation: tick.violation });
  }
  return { ...tick, delivery };
}

async function pollRunBudgetGuardState(
  params: RunBudgetGuardPoll,
  pollBudget: typeof pollBudgetGuardStep,
  sendNudge: boolean,
): Promise<PollBudgetGuardStepResult> {
  const run = getRun(params.runId);
  if (!run) throw new Error(`Run not found: ${params.runId}`);
  const monitorStateAtStart = run.monitorState;
  const vars = await loadSlotVars(params.slotId);
  const context = selectAgentContext(run, { role: primaryRoleForFlow(run.flowType) });
  const retainedSession = resolveRunRetainedSessionBinding(run, context);
  const resolvedSession =
    run.transport === 'native' || retainedSession.binding
      ? null
      : await resolveRunnerSessionForRun(run, vars);
  const tickWindow =
    params.budgetWindowId ?? params.monitorStartedAt ?? budgetWindowIdOf(monitorStateAtStart);
  const callerDelivery =
    params.delivery ?? restoreBudgetDeliveryForWindow(monitorStateAtStart, tickWindow);
  const persistedBefore = restoreBudgetDeliveryForWindow(monitorStateAtStart, tickWindow);
  const startingDelivery =
    (budgetGuardSettled(persistedBefore) && !budgetGuardSettled(callerDelivery)) ||
    persistedBefore.attempts > callerDelivery.attempts
      ? persistedBefore
      : callerDelivery;
  const tick = await pollBudget({
    runId: params.runId,
    slotId: params.slotId,
    flowType: run.flowType,
    runner: run.metrics.runner,
    runnerSessionPath:
      retainedSession.binding?.runnerSessionPath ??
      resolvedSession?.runnerSessionPath ??
      run.metrics.runnerSessionPath ??
      null,
    maxTurns: params.maxTurns,
    maxTotalTokens: params.maxTotalTokens,
    delivery: startingDelivery,
    budgetUsage:
      params.budgetUsage ?? monitorStateAtStart?.budgetUsage ?? emptyBudgetUsageSampleState(),
    agentStatus: params.agentStatus,
    sendNudge,
    deliverNudge: (...args) => {
      const state = getRun(params.runId)?.monitorState;
      if (state) {
        const live = restoreBudgetDeliveryForWindow(state, tickWindow);
        if (budgetWindowIdOf(state) !== tickWindow || budgetGuardSettled(live))
          return Promise.resolve('not-attempted');
      }
      return sendOneShotWorkerInstruction(...args);
    },
  });

  return persistBudgetGuardTickResult(params, tickWindow, startingDelivery, persistedBefore, tick);
}

/**
 * Production budget tick: resolve the run's live session, execute the bounded
 * guard, and durably persist warning/delivery state before returning. Scripted
 * runner validation calls this same entry point against a real runner session.
 */
export async function pollRunBudgetGuard(
  params: RunBudgetGuardPoll,
  pollBudget = pollBudgetGuardStep,
): Promise<PollBudgetGuardStepResult> {
  // Pause can leave a send unwinding as Resume starts another monitor. Keep
  // this run's send slot until the first transport outcome is persisted.
  const ownsSend = params.sendNudge && !budgetNudgesInFlight.has(params.runId);
  if (ownsSend) budgetNudgesInFlight.add(params.runId);
  try {
    return await pollRunBudgetGuardState(params, pollBudget, ownsSend);
  } finally {
    if (ownsSend) budgetNudgesInFlight.delete(params.runId);
  }
}

/** Execute step 2b of the monitor poll loop: sample soft usage budget and record violations/warnings. */
export async function runBudgetGuardPollStep(options: {
  runId: string;
  slotId: string;
  generation: number;
  config: MonitorConfig;
  state: MonitorState;
  agentStatus: AgentLiveStatus;
  allViolations: MonitorResult['violations'];
  snapshots: MonitorSnapshot[];
}): Promise<void> {
  const { runId, slotId, generation, config, state, agentStatus, allViolations, snapshots } =
    options;
  const budgetRunner = getRun(runId)?.metrics.runner ?? null;
  if (state.budgetRunnerId !== undefined && state.budgetRunnerId !== budgetRunner) {
    state.delivery = advanceBudgetDelivery(state.delivery, { kind: 'runner-changed' });
  }
  state.budgetRunnerId = budgetRunner;
  if (!hasUsageBudget(config) || budgetGuardSettled(state.delivery)) return;

  const priorPhase = state.delivery.phase;
  const priorSkipped = state.budgetUsage.skippedOversizedRecords ?? 0;
  const tick = await pollRunBudgetGuard({
    runId,
    slotId,
    maxTurns: config.maxTurns,
    maxTotalTokens: config.maxTotalTokens,
    delivery: state.delivery,
    budgetUsage: state.budgetUsage,
    monitorStartedAt: new Date(state.startedAt).toISOString(),
    budgetWindowId: state.budgetWindowId,
    generation,
    agentStatus,
    sendNudge: true,
  });
  state.budgetUsage = tick.budgetUsage;
  state.delivery = tick.delivery;
  if (priorPhase !== 'unenforceable' && state.delivery.phase === 'unenforceable') {
    console.warn(
      `[run-monitor] run ${runId.slice(0, 8)} — usage budget not enforceable for runner ${budgetRunner ?? 'unknown'}: ${state.delivery.operatorMessage}`,
    );
  }
  if (priorPhase !== 'abandoned' && state.delivery.phase === 'abandoned') {
    console.warn(
      `[run-monitor] run ${runId.slice(0, 8)} — budget warning unconfirmed after ${state.delivery.attempts} attempts; giving up on pane delivery`,
    );
  }
  if ((tick.budgetUsage.skippedOversizedRecords ?? 0) > priorSkipped) {
    console.warn(
      `[run-monitor] run ${runId.slice(0, 8)} — ${tick.budgetUsage.skippedOversizedRecords} transcript record(s) too large to parse; their usage is uncounted`,
    );
  }
  if (tick.unavailableReason && tick.unavailableReasonChanged) {
    console.warn(
      `[run-monitor] run ${runId.slice(0, 8)} — budget usage unavailable: ${tick.unavailableReason}`,
    );
  }
  if (tick.violation) {
    allViolations.push({
      type: tick.violation.type,
      message: tick.violation.message,
      timestamp: tick.violation.timestamp,
    });
    snapshots.push({
      timestamp: tick.violation.timestamp,
      trigger: 'violation',
      violation: { type: tick.violation.type, message: tick.violation.message },
    });
    console.warn(`[run-monitor] run ${runId.slice(0, 8)} — ${tick.violation.message}`);
    if (tick.nudgeSent && tick.violation.nudgeSent) {
      snapshots.push({ timestamp: tick.violation.nudgeSent, trigger: 'nudge' });
    }
  }
}
