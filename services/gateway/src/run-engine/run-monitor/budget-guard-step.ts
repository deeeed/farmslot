// Single-poll evaluation and warning delivery for the soft usage budget guard.
import {
  type AgentContext,
  type AgentRole,
  type FlowType,
  type MonitorViolation,
  primaryRoleForFlow,
} from '@farmslot/protocol';

import { resolveAgentTarget, selectAgentContext } from '../../agents/contexts.js';
import { loadSlotVars } from '../../core/config.js';
import { readNativeWorkerSnapshot } from '../../runners/native/worker-control.js';
import { classifyMonitorProgress } from '../../runners/observability-progress.js';
import {
  readRunnerActivityFromObservability,
  readRunnerBackgroundWorkState,
  readRunnerTurnState,
} from '../../runners/registry.js';
import { getRun } from '../../runs/store.js';
import {
  advanceBudgetDelivery,
  budgetDeliveryDecision,
  type BudgetDeliveryEvent,
  type BudgetDeliveryState,
} from '../budget-delivery-state.js';
import {
  type BudgetUsageSampleResult,
  type BudgetUsageSampleState,
  sampleBudgetUsage,
} from '../budget-usage-sample.js';
import {
  buildUsageBudgetNudgeMessage,
  evaluateFlowUsageBudget,
  formatUsageBudgetMessage,
} from '../flow-usage-budget.js';

import { sendOneShotWorkerInstruction, shouldSkipMonitorNudge } from './nudges.js';
import { workerNudgesSupported } from './runtime.js';
import type { AgentLiveStatus, PollBudgetGuardStepResult } from './types.js';

export interface PollBudgetGuardStepParams {
  runId: string;
  slotId: string;
  flowType: FlowType;
  runner?: string | null;
  runnerSessionPath?: string | null;
  maxTurns: number | null;
  maxTotalTokens: number | null;
  /** Guard state carried from the previous poll. */
  delivery: BudgetDeliveryState;
  budgetUsage: BudgetUsageSampleState;
  agentStatus: AgentLiveStatus;
  /** When false, skip tmux nudge (CLI/local proof without a live pane). */
  sendNudge: boolean;
  /** Optional local host stub for focused tests. Production monitor always loads real vars. */
  localVarsStub?: { host: string; machine: string; slotId: string; remoteRepo?: string };
  /** Test seam for confirmed-delivery retry behavior; production uses sendOneShotWorkerInstruction. */
  deliverNudge?: typeof sendOneShotWorkerInstruction;
  /** Test seam for the runner's turn state; production reads runner observability. */
  runnerMidTurnStub?: boolean;
}

/**
 * Whether the runner is mid-turn, from its structured progress verdict.
 *
 * Read here rather than inside the send so the guard has exactly one place that decides
 * whether it may deliver. Splitting that decision across the policy layer and the sender
 * is how two busy detectors came to disagree about which holds counted.
 */
async function isRunnerMidTurn(
  runId: string,
  slotId: string,
  role?: AgentRole,
  contextId?: string,
): Promise<boolean> {
  const run = getRun(runId);
  if (!run) return false;
  try {
    if (run.transport === 'native') {
      const snapshot = await readNativeWorkerSnapshot(runId, role, contextId);
      return snapshot.session.state !== 'idle' || snapshot.pendingRequests.length > 0;
    }
    const vars = await loadSlotVars(slotId);
    const session = (await resolveAgentTarget(slotId, { runId, role, contextId })).target;
    const runner = run.metrics.runner ?? 'claude';
    const progress = classifyMonitorProgress({
      activity: await readRunnerActivityFromObservability(vars, session, runner),
      turnState: await readRunnerTurnState(vars, session, runner),
      backgroundWork: await readRunnerBackgroundWorkState(vars, session, runner),
    });
    return progress === 'making-progress';
  } catch (error) {
    // An unreadable progress signal is not evidence the runner is busy. Treating it as
    // busy would hold the warning behind a hook lapse; the send helper owns its own
    // degraded window and the attempt cap bounds the result.
    console.warn(
      `[run-monitor] run ${runId.slice(0, 8)} — runner progress unreadable: ${(error as Error).message}`,
    );
    return run.transport === 'native';
  }
}

async function sampleBudgetUsageForStep(
  params: PollBudgetGuardStepParams,
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
): Promise<BudgetUsageSampleResult> {
  if (getRun(params.runId)?.transport === 'native') {
    return {
      turns: null,
      totalTokens: null,
      availability: 'unavailable',
      unavailableReason: 'Native worker usage accounting is unavailable',
      enforcementFailure: true,
      unsupportedRunner: true,
      nextState: {
        ...params.budgetUsage,
        unavailableReason: 'Native worker usage accounting is unavailable',
      },
    };
  }
  return sampleBudgetUsage({
    slotId: params.slotId,
    vars,
    runner: params.runner,
    runnerSessionPath: params.runnerSessionPath,
    prior: params.budgetUsage,
  });
}

function buildBudgetDeliveryEvent(
  sample: BudgetUsageSampleResult,
  params: Pick<PollBudgetGuardStepParams, 'flowType' | 'maxTurns' | 'maxTotalTokens'>,
): BudgetDeliveryEvent {
  if (sample.enforcementFailure) {
    // Neither a runner without a session-usage provider (cursor, grok, …) nor a
    // transcript that moved under us is something the worker did, so both are recorded
    // for the operator rather than turned into a scope accusation.
    const reason = sample.unsupportedRunner
      ? `usage budget enforcement unsupported (${sample.unavailableReason ?? 'runner exposes no session usage'}). ` +
        'Budget ceilings are not enforced for this runner; no worker action is implied.'
      : `usage budget accounting lost (${sample.unavailableReason ?? 'transcript continuity broken'}). ` +
        'Ceilings are no longer enforced for this run; no worker action is implied.';
    // A runner with no provider can never gain one, and lost transcript integrity is
    // latched by the sampler. Anything that can clear must not retire the run.
    return {
      kind: 'accounting-unenforceable',
      message: reason,
      permanent: sample.unsupportedRunner === true || sample.accountingIntegrityLost === true,
    };
  }
  if (sample.availability !== 'unavailable') {
    const evaluation = evaluateFlowUsageBudget(
      { turns: sample.turns, totalTokens: sample.totalTokens },
      { maxTurns: params.maxTurns, maxTotalTokens: params.maxTotalTokens },
    );
    return evaluation.exceeded
      ? { kind: 'usage-breached', message: formatUsageBudgetMessage(params.flowType, evaluation) }
      : { kind: 'usage-within-budget' };
  }
  // Unavailable without an enforcement failure is a transient read; nothing learned.
  return { kind: 'usage-within-budget' };
}

async function deliverBudgetWarningIfDue(
  params: PollBudgetGuardStepParams,
  delivery: BudgetDeliveryState,
  violation: MonitorViolation | null,
  context: AgentContext | null | undefined,
  raiseViolation: (message: string) => MonitorViolation,
): Promise<{ delivery: BudgetDeliveryState; nudgeSent: boolean }> {
  let nextDelivery = delivery;
  let nudgeSent = false;
  const runnerMidTurn =
    params.runnerMidTurnStub ??
    (await isRunnerMidTurn(params.runId, params.slotId, context?.role, context?.id));
  const decision = budgetDeliveryDecision(nextDelivery, { runnerMidTurn, now: Date.now() });
  if (!decision.deliver) {
    if (nextDelivery.phase === 'breach-pending') {
      // Owed but not now — the runner is mid-turn. Recording the hold is what bounds it.
      nextDelivery = advanceBudgetDelivery(nextDelivery, {
        kind: 'delivery-held',
        now: Date.now(),
      });
    }
    return { delivery: nextDelivery, nudgeSent };
  }

  const run = getRun(params.runId);
  const deliveryViolation = violation ?? raiseViolation(decision.message);
  if (run && !(await workerNudgesSupported(run, params.slotId))) {
    // Waiting cannot help: this runner will never accept a pane instruction.
    nextDelivery = advanceBudgetDelivery(nextDelivery, {
      kind: 'delivery-impossible',
      message: `runner ${run.metrics.runner ?? 'unknown'} cannot receive pane instructions`,
    });
    return { delivery: nextDelivery, nudgeSent };
  }
  if (!run || shouldSkipMonitorNudge(run, deliveryViolation, params.agentStatus)) {
    return { delivery: nextDelivery, nudgeSent };
  }

  try {
    const outcome = await (params.deliverNudge ?? sendOneShotWorkerInstruction)(
      params.runId,
      params.slotId,
      {
        text: buildUsageBudgetNudgeMessage(decision.message),
        key: 'budget',
        channel: 'run-monitor-budget',
      },
      context?.role,
      context?.id,
    );
    nudgeSent = outcome === 'confirmed';
    nextDelivery = advanceBudgetDelivery(
      nextDelivery,
      outcome === 'confirmed'
        ? { kind: 'delivery-confirmed' }
        : outcome === 'attempted'
          ? { kind: 'delivery-typed' }
          : { kind: 'delivery-held', now: Date.now() },
    );
    if (nudgeSent && violation) violation.nudgeSent = new Date().toISOString();
  } catch (err) {
    // The send helper reports a mutated pane as `attempted` rather than throwing,
    // so a throw here is a fault around it and the pane state is unknown. Treat it
    // as a hold: it starts the bound without spending an attempt.
    console.warn(
      `[run-monitor] budget nudge delivery failed for run ${params.runId.slice(0, 8)}: ${(err as Error).message}`,
    );
    nextDelivery = advanceBudgetDelivery(nextDelivery, { kind: 'delivery-held', now: Date.now() });
  }
  return { delivery: nextDelivery, nudgeSent };
}

/**
 * One monitor poll of the soft usage budget. Runner resolution and persistence
 * are owned by pollRunBudgetGuard, the production entry used by monitorRun.
 */
export async function pollBudgetGuardStep(
  params: PollBudgetGuardStepParams,
): Promise<PollBudgetGuardStepResult> {
  const vars = params.localVarsStub
    ? (params.localVarsStub as Awaited<ReturnType<typeof loadSlotVars>>)
    : await loadSlotVars(params.slotId);
  const priorUnavailable = params.budgetUsage.unavailableReason;
  const sample = await sampleBudgetUsageForStep(params, vars);
  let violation: MonitorViolation | null = null;
  let nudgeSent = false;

  // Counters already measure only this run: providers report increments and a warm
  // handoff starts them at the pin. There is nothing left to subtract.
  const budgetUsage: BudgetUsageSampleState = sample.nextState;

  // What this poll observed, as one event. Nothing else in here may change the guard's
  // mind — the transition function owns that, so a later observation cannot silently
  // overwrite an earlier conclusion the way a shared message variable could.
  const event = buildBudgetDeliveryEvent(sample, params);
  const priorDelivery = params.delivery;
  let delivery = advanceBudgetDelivery(priorDelivery, event);

  const runForContext = getRun(params.runId);
  const context = runForContext
    ? selectAgentContext(runForContext, { role: primaryRoleForFlow(params.flowType) })
    : undefined;
  const raiseViolation = (message: string): MonitorViolation => ({
    slotId: params.slotId,
    role: context?.role,
    contextId: context?.id,
    type: 'budget',
    message,
    nudgeSent: null,
    timestamp: new Date().toISOString(),
  });

  // A phase leaving `ok` is the one-shot: it is what the operator is told about.
  if (priorDelivery.phase === 'ok' && delivery.phase !== 'ok') {
    violation = raiseViolation(
      delivery.pendingMessage ?? delivery.operatorMessage ?? 'usage budget',
    );
  }

  if (params.sendNudge) {
    const result = await deliverBudgetWarningIfDue(
      params,
      delivery,
      violation,
      context,
      raiseViolation,
    );
    delivery = result.delivery;
    nudgeSent = result.nudgeSent;
  }

  return {
    delivery,
    budgetUsage,
    sampleTurns: sample.turns,
    sampleTotalTokens: sample.totalTokens,
    chargeTurns: sample.turns,
    chargeTotalTokens: sample.totalTokens,
    availability: sample.availability,
    unavailableReason: sample.unavailableReason,
    unavailableReasonChanged: Boolean(
      sample.availability === 'unavailable' &&
      sample.unavailableReason &&
      sample.unavailableReason !== priorUnavailable,
    ),
    violation,
    nudgeSent,
    unsupportedRunner: sample.unsupportedRunner === true,
  };
}
