// Monitor blocked-decision creation, waiting, and settlement.
import { randomUUID } from 'node:crypto';

import {
  type AgentContext,
  Events,
  interactiveHandoffDecisionActions,
  isTerminalRunStatus,
  parseInteractiveHandoffTimeoutMinutes,
  primaryRoleForFlow,
  type Run,
  type RunDecision,
} from '@farmslot/protocol';
import { literalReplacement } from '@farmslot/protocol/scripts/literal-replacement.mjs';

import { selectAgentContext } from '../../agents/contexts.js';
import { readNativeWorkerSnapshot } from '../../runners/native/worker-control.js';
import { runnerSupportsNativeTaskReuse } from '../../runners/registry.js';
import { readRunProgress, runDecisionWaitingStatus } from '../../runners/run-progress.js';
import { getRun, updateRun } from '../../runs/store.js';
import { pendingDecisionForRun } from '../decision-projection.js';
import { WORKER_QUESTION_RESUME_ACTION } from '../worker-question.js';

import { armInteractiveHandoffAutoRecovery } from './handoff-recovery.js';
import {
  broadcastMonitorEvent,
  deleteDecisionResolver,
  registerDecisionResolver,
} from './runtime.js';
import { type HandoffQuestionProbe, INTERACTIVE_HANDOFF_DESCRIPTION } from './types.js';

// A question handoff offers a way back to monitoring ahead of Abort.
function withWorkerQuestionAction(
  actions: RunDecision['actions'],
  question: HandoffQuestionProbe | undefined,
): RunDecision['actions'] {
  if (!question) return actions;
  const abort = actions.findIndex((action) => action.id === 'abort');
  return abort === -1
    ? [...actions, WORKER_QUESTION_RESUME_ACTION]
    : [...actions.slice(0, abort), WORKER_QUESTION_RESUME_ACTION, ...actions.slice(abort)];
}

async function resolveNativeResumeCapabilities(
  runId: string,
  run: Run,
  reason: string,
  monitorCtx: AgentContext | null | undefined,
): Promise<{ resumeNativeWorker: boolean; resumeUnavailableReason?: string }> {
  if (
    run.transport === 'native' &&
    reason === 'interactive_handoff' &&
    runnerSupportsNativeTaskReuse(monitorCtx?.runner ?? run.metrics.runner) &&
    monitorCtx?.runnerSessionId &&
    monitorCtx.nativeSession?.generation
  ) {
    const { session } = await readNativeWorkerSnapshot(runId, undefined, monitorCtx.id);
    return {
      resumeNativeWorker: session.capabilities.resume && session.processStopped === true,
      resumeUnavailableReason: session.capabilities.resumeUnavailableReason,
    };
  }
  return { resumeNativeWorker: false };
}

function buildBlockedDecisionRecord(options: {
  runId: string;
  run: Run;
  decisionId: string;
  reason: string;
  description: string;
  actions: RunDecision['actions'];
  monitorCtx: AgentContext | null | undefined;
  resumeNativeWorker: boolean;
  resumeUnavailableReason?: string;
  question?: HandoffQuestionProbe;
  decisionContext?: Record<string, unknown>;
  payload?: RunDecision['payload'];
}): RunDecision {
  const {
    runId,
    run,
    decisionId,
    reason,
    description,
    actions,
    monitorCtx,
    resumeNativeWorker,
    resumeUnavailableReason,
    question,
    decisionContext,
    payload,
  } = options;
  const extendMinutes =
    reason === 'interactive_handoff'
      ? parseInteractiveHandoffTimeoutMinutes(description)
      : undefined;

  return {
    id: decisionId,
    type: `monitor_${reason}`,
    title: `Run ${runId.slice(0, 8)} — ${reason.replaceAll('_', ' ')}`,
    description:
      run.transport === 'native' && reason === 'interactive_handoff'
        ? description.replace(
            INTERACTIVE_HANDOFF_DESCRIPTION,
            literalReplacement(
              resumeNativeWorker
                ? 'The worker has not reported task completion. Resume its saved conversation to continue, or check for a completion report.'
                : `The worker has not reported task completion. ${resumeUnavailableReason ?? 'Check for a completion report or continue through its available task controls.'}`,
            ),
          )
        : description,
    actions:
      reason === 'interactive_handoff'
        ? withWorkerQuestionAction(
            interactiveHandoffDecisionActions({
              extendMinutes,
              resumeNativeWorker,
            }),
            question,
          )
        : actions,
    createdAt: new Date().toISOString(),
    context:
      reason === 'interactive_handoff'
        ? {
            signalFile: monitorCtx?.signalFile ?? null,
            ...(extendMinutes != null ? { extendMinutes } : {}),
            ...(question ? { workerQuestion: true } : {}),
            ...(decisionContext ?? {}),
          }
        : decisionContext,
    ...(payload ? { payload } : {}),
  };
}

export interface BlockedDecisionOptions {
  context?: Record<string, unknown>;
  payload?: RunDecision['payload'];
  blockedError?: string;
}

export async function createBlockedDecision(
  runId: string,
  reason: string,
  description: string,
  actions: RunDecision['actions'] = [
    { id: 'continue', label: 'Continue', style: 'primary' },
    { id: 'abort', label: 'Abort Run', style: 'danger' },
  ],
  owner: { signal: AbortSignal; generation: number },
  question?: HandoffQuestionProbe,
  /** Pre-allocated so a caller can record the card's identity before it exists. */
  decisionId: string = randomUUID(),
  options?: BlockedDecisionOptions,
): Promise<string> {
  const run = getRun(runId);
  if (!run) throw new Error('Run not found');
  // Async status/signal probes can finish after cancellation, pause or a newer
  // engine loop. A retired monitor cannot create a decision or rewrite run status.
  const current = () =>
    getRun(runId) === run &&
    !owner.signal.aborted &&
    (run.engineState?.generation ?? 0) === owner.generation &&
    !['done', 'failed', 'cancelled', 'paused'].includes(run.status);
  if (!current()) return 'abort';

  const monitorCtx = selectAgentContext(run, { role: primaryRoleForFlow(run.flowType) });
  const { resumeNativeWorker, resumeUnavailableReason } = await resolveNativeResumeCapabilities(
    runId,
    run,
    reason,
    monitorCtx,
  );
  if (!current()) return 'abort';

  const generation = run.engineState?.generation ?? 0;
  const decision = buildBlockedDecisionRecord({
    runId,
    run,
    decisionId,
    reason,
    description,
    actions,
    monitorCtx,
    resumeNativeWorker,
    resumeUnavailableReason,
    question,
    decisionContext: options?.context,
    payload: options?.payload,
  });

  const progress = await readRunProgress(run);
  if (!current()) return 'abort';
  run.decisions.push(decision);
  updateRun(runId, {
    status: runDecisionWaitingStatus(run, progress, reason),
    ...(options?.blockedError ? { error: options.blockedError } : {}),
    decisions: run.decisions,
  });
  broadcastMonitorEvent(Events.RUN_DECISION_NEW, {
    runId,
    decision: pendingDecisionForRun(run, decision),
    slotId: run.slotId,
  });
  broadcastMonitorEvent(Events.RUN_UPDATED, { run: getRun(runId) });

  // ADR-075: reconcile operator-wait posture when a monitored run enters a
  // `blocked`/`human-gating` decision wait so `waitPolicy: 'free-slot'` (or
  // constrained-machine default) parks the slot without deadlocking synchronous
  // decision waiters. A live native worker waiting on a mid-turn approval or
  // question RPC must keep its session process alive so the operator can answer it.
  if (run.slotId && !(question && run.transport === 'native')) {
    void import('../resource-posture.js')
      .then(({ reconcileRunPosture }) => reconcileRunPosture({ runId, boundary: 'operator-wait' }))
      .catch((error: unknown) => {
        console.warn(
          `[run-monitor] operator-wait posture for ${runId.slice(0, 8)} deferred: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  return waitForMonitorDecision(
    runId,
    decision,
    generation,
    reason === 'interactive_handoff' ? question : undefined,
  );
}

/** Wait for a monitor decision, then settle it and resume monitoring. */
export async function waitForMonitorDecision(
  runId: string,
  decision: RunDecision,
  generation: number,
  question?: HandoffQuestionProbe,
): Promise<string> {
  const slotId = getRun(runId)?.slotId;
  // Wait for resolution. Interactive handoffs also auto-resolve when a fresh
  // terminal signal lands on the slot — no operator round-trip required.
  let disarmAutoRecovery: (() => void) | undefined;
  const actionId = await new Promise<string>((resolve) => {
    registerDecisionResolver(decision.id, resolve);
    if (decision.type === 'monitor_interactive_handoff' && slotId) {
      disarmAutoRecovery = armInteractiveHandoffAutoRecovery(
        runId,
        slotId,
        decision,
        resolve,
        question,
      );
    }
  });
  disarmAutoRecovery?.();
  deleteDecisionResolver(decision.id);

  // Recovery may replace the decision array while this waiter is suspended.
  // Settle the current record, preserving its durable recovery intent and newer decisions.
  const latest = getRun(runId);
  const currentDecision = latest?.decisions.find((candidate) => candidate.id === decision.id);
  if (
    !latest ||
    !currentDecision ||
    (latest.engineState?.generation ?? 0) !== generation ||
    isTerminalRunStatus(latest.status) ||
    (currentDecision.resolvedAt && currentDecision.resolvedAction !== actionId)
  )
    return 'abort';
  updateRun(runId, {
    status: 'monitoring',
    decisions: latest.decisions.map((candidate) =>
      candidate.id === decision.id
        ? {
            ...candidate,
            resolvedAt: candidate.resolvedAt ?? new Date().toISOString(),
            resolvedAction: actionId,
          }
        : candidate,
    ),
  });
  broadcastMonitorEvent(Events.RUN_DECISION_RESOLVED, {
    runId,
    decisionId: decision.id,
    actionId,
  });
  broadcastMonitorEvent(Events.RUN_UPDATED, { run: getRun(runId) });

  return actionId;
}
