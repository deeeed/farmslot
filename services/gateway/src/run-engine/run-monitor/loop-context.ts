// Monitor loop context creation, decision-wait accounting, and runner-failure recovery.
import { randomUUID } from 'node:crypto';

import {
  type AgentContext,
  CONTEXT_TOO_LARGE_ERROR_CODE,
  contextTooLargeDecisionActions,
  MONITOR_CONTEXT_TOO_LARGE_REASON,
  type MonitorSnapshot,
  PipelineSteps,
  primaryRoleForFlow,
  type Run,
  type RunDecision,
  type RunOperatorWait,
  type WorkerSignal,
  type WorkerTerminalContractDocument,
} from '@farmslot/protocol';

import { selectAgentContext } from '../../agents/contexts.js';
import {
  RunnerContextTooLargeError,
  RunnerExecutionError,
  RunnerQuotaExhaustedError,
} from '../../runners/runner-execution-error.js';
import { getRun } from '../../runs/store.js';
import { tryOfferProviderFallback } from '../provider-fallback.js';

import {
  fenceExhaustedAccount,
  finishPendingAccountSwitch,
  hasPendingAccountSwitch,
  monitoredSeatLabel,
  switchExhaustedAccount,
} from './account-failover.js';
import { type BlockedDecisionOptions, createBlockedDecision } from './decisions.js';
import {
  checkAgentLive,
  readNativeHostLoss,
  readOpenWorkerQuestion,
  waitForWorkerStart,
} from './liveness.js';
import { buildNudgeMessage, sendOneShotWorkerInstruction } from './nudges.js';
import { broadcastMonitorEvent } from './runtime.js';
import { shouldHoldForMissingTerminalSignal } from './signal-freshness.js';
import { commitGateWait, persistGateWaitStart } from './state-persistence.js';
import {
  type AgentLiveStatus,
  type ArtifactContractNotice,
  type HandoffQuestionProbe,
  type MonitorConfig,
  type MonitorResult,
  type MonitorState,
  STUCK_GRACE_EXEMPT_DECISIONS,
  type WorkerInstructionDelivery,
} from './types.js';
import { detectViolations } from './violations.js';

export interface MonitorObservations {
  workerStatus?: typeof checkAgentLive;
  waitForWorker?: typeof waitForWorkerStart;
  violations?: typeof detectViolations;
  question?: typeof readOpenWorkerQuestion;
  hostLoss?: typeof readNativeHostLoss;
  /** Test seam for the resume that follows a cleared runner failure. */
  deliverResume?: typeof sendOneShotWorkerInstruction;
}

export interface MonitorLoopContext {
  readonly runId: string;
  readonly slotId: string;
  readonly signal: AbortSignal;
  readonly generation: number;
  readonly initialRun: Run;
  readonly config: MonitorConfig;
  readonly terminalContract: WorkerTerminalContractDocument | null;
  readonly observeWorker: typeof checkAgentLive;
  readonly waitForWorker: typeof waitForWorkerStart;
  readonly observeViolations: typeof detectViolations;
  readonly observeQuestion: typeof readOpenWorkerQuestion;
  readonly observeHostLoss: typeof readNativeHostLoss;
  readonly deliverInstruction: typeof sendOneShotWorkerInstruction;
  readonly state: MonitorState;
  readonly gateWait: { ms: number };
  readonly allViolations: MonitorResult['violations'];
  readonly snapshots: MonitorSnapshot[];
  monitorContext: AgentContext | null | undefined;
  pollCount: number;
  answeredFailureAt: number | undefined;
  pushedTerminalSignal: boolean;
  latestSignal: WorkerSignal | undefined;
  /** The last signal check could not read the slot, so it proves nothing about the worker. */
  signalUnreadable: boolean;
  projectedWait: Run['waitingForOperator'];
  /** The worker's native host stopped and its saved session may still be resumed. */
  hostLossWait: Omit<RunOperatorWait, 'contextId' | 'attemptId'> | undefined;
  hostLossPolledAt: number | undefined;
  signalResolve: (() => void) | undefined;
  signalPromise: Promise<void>;
  warnedNoSignalPath: boolean;
  lastArtifactContractMessage: string | null;
  artifactContractNotice: ArtifactContractNotice;
}

export function armSignalPromise(ctx: MonitorLoopContext): void {
  ctx.signalPromise = new Promise<void>((resolve) => {
    ctx.signalResolve = resolve;
  });
}

export function createMonitorLoopContext(options: {
  runId: string;
  slotId: string;
  signal: AbortSignal;
  initialRun: Run;
  config: MonitorConfig;
  terminalContract: WorkerTerminalContractDocument | null;
  state: MonitorState;
  gateWaitMs: number;
  observations: MonitorObservations;
}): MonitorLoopContext {
  const {
    runId,
    slotId,
    signal,
    initialRun,
    config,
    terminalContract,
    state,
    gateWaitMs,
    observations,
  } = options;
  const ctx: MonitorLoopContext = {
    runId,
    slotId,
    signal,
    generation: initialRun.engineState?.generation ?? 0,
    initialRun,
    config,
    terminalContract,
    observeWorker: observations.workerStatus ?? checkAgentLive,
    waitForWorker: observations.waitForWorker ?? waitForWorkerStart,
    observeViolations: observations.violations ?? detectViolations,
    observeQuestion: observations.question ?? readOpenWorkerQuestion,
    observeHostLoss: observations.hostLoss ?? readNativeHostLoss,
    deliverInstruction: observations.deliverResume ?? sendOneShotWorkerInstruction,
    state,
    gateWait: { ms: gateWaitMs },
    allViolations: [],
    snapshots: [],
    // The monitor follows the flow-owned primary worker for this run. Secondary
    // roles such as review and ci-fix have their own watchers/signals and
    // must not retarget the main completion monitor mid-run.
    monitorContext: selectAgentContext(initialRun, {
      role: primaryRoleForFlow(initialRun.flowType),
    }),
    pollCount: 0,
    answeredFailureAt: undefined,
    pushedTerminalSignal: false,
    latestSignal: undefined,
    signalUnreadable: false,
    projectedWait: undefined,
    // The window an earlier monitor opened goes on across a gateway restart.
    hostLossWait:
      initialRun.waitingForOperator?.cause === 'native-host-stopped'
        ? initialRun.waitingForOperator
        : undefined,
    hostLossPolledAt: undefined,
    signalResolve: undefined,
    signalPromise: Promise.resolve(),
    warnedNoSignalPath: false,
    lastArtifactContractMessage: null,
    artifactContractNotice: 'not-attempted',
  };
  armSignalPromise(ctx);
  return ctx;
}

export function currentMonitorContext(ctx: MonitorLoopContext): AgentContext | null | undefined {
  const latestRun = getRun(ctx.runId) ?? ctx.initialRun;
  const next = selectAgentContext(latestRun, { role: primaryRoleForFlow(latestRun.flowType) });
  if (next) ctx.monitorContext = next;
  return ctx.monitorContext;
}

export function holdIfMissingSignal(
  ctx: MonitorLoopContext,
  current: Pick<Run, 'flowType' | 'mode' | 'transport'>,
): boolean {
  return shouldHoldForMissingTerminalSignal(ctx.terminalContract, current);
}

export async function createMonitorDecision(
  ctx: MonitorLoopContext,
  id: string,
  reason: string,
  description: string,
  actions?: RunDecision['actions'],
  question?: HandoffQuestionProbe,
  decisionOptions?: BlockedDecisionOptions,
): Promise<string> {
  const waitingSince = Date.now();
  // The card's id is allocated here, not inside the decision, so the wait
  // marker and the card an operator answers carry the same identity.
  const decisionId = randomUUID();
  // Persisted before the wait, so a restart while the operator is still
  // reading the card can credit the slice this process never finished.
  await persistGateWaitStart(ctx.runId, waitingSince, decisionId, {
    windowStartedAtMs: ctx.state.startedAt,
    generation: ctx.generation,
  });
  try {
    return await createBlockedDecision(
      id,
      reason,
      description,
      actions,
      { signal: ctx.signal, generation: ctx.generation },
      question,
      decisionId,
      decisionOptions,
    );
  } finally {
    ctx.gateWait.ms += Date.now() - waitingSince;
    // One durable write: the credit lands with the marker's removal, and only
    // the marker this wait wrote is removed.
    await commitGateWait(ctx.runId, ctx.gateWait.ms, {
      ownedDecisionId: decisionId,
      windowStartedAtMs: ctx.state.startedAt,
    });
    // The worker was idle for as long as the card was up, and that idleness
    // is ours, not its. Not for `max_nudges`, where the worker is already stuck.
    if (!STUCK_GRACE_EXEMPT_DECISIONS.has(reason)) {
      ctx.state.operatorResumedAt = Date.now();
    }
  }
}

/** The answer when the run's policy already moved the worker to another account. */
export const ACCOUNT_SWITCHED = 'account-switched';

/** Hold on a failed provider: restore it and Continue, switch where privacy allows, or abort. */
export async function createRunnerUnavailableDecision(
  ctx: MonitorLoopContext,
  message: string,
  quota?: RunnerQuotaExhaustedError,
): Promise<string> {
  if (quota) currentMonitorContext(ctx);
  if (quota?.switchPending && (await finishPendingAccountSwitch(ctx))) return ACCOUNT_SWITCHED;
  if (quota && !quota.switchPending) await fenceExhaustedAccount(ctx);
  const offer = await tryOfferProviderFallback(
    {
      runId: ctx.runId,
      step: PipelineSteps.MONITOR,
      cause: quota ? 'usage_limit' : 'runner_unavailable',
      detail: message,
      ...(quota ? { workerLabel: monitoredSeatLabel(ctx) } : {}),
    },
    broadcastMonitorEvent,
  );
  if (quota && !quota.switchPending && offer && (await switchExhaustedAccount(ctx, quota, offer)))
    return ACCOUNT_SWITCHED;
  return createMonitorDecision(
    ctx,
    ctx.runId,
    'runner_unavailable',
    `${message} Restore the provider account or authentication in the retained runner pane, then choose Continue. The worktree and current task state are preserved.`,
    offer
      ? [
          { id: 'continue', label: 'Continue', style: 'primary' },
          ...offer.actions,
          { id: 'abort', label: 'Abort Run', style: 'danger' },
        ]
      : undefined,
    undefined,
    offer ? { payload: offer.payload } : undefined,
  );
}

/**
 * Continue the worker after the operator cleared a runner failure.
 *
 * The stuck and idle branches deliver through `sendNudge`; a
 * `runner_unavailable` card used to fall through with nothing sent, so the
 * pane kept whatever half-finished turn it died on.
 */
export async function deliverRunnerResume(
  ctx: MonitorLoopContext,
  message: string,
  failedAt?: number,
): Promise<void> {
  const context = currentMonitorContext(ctx);
  let delivery: WorkerInstructionDelivery = 'not-attempted';
  try {
    delivery = await ctx.deliverInstruction(
      ctx.runId,
      ctx.slotId,
      {
        text: buildNudgeMessage({
          slotId: ctx.slotId,
          role: context?.role,
          contextId: context?.id,
          type: 'error',
          message,
          nudgeSent: null,
          timestamp: new Date().toISOString(),
        }),
        key: 'runner-resume',
        channel: 'run-monitor-resume',
        acceptanceSinceMs: failedAt === undefined ? undefined : failedAt + 1,
      },
      context?.role,
      context?.id,
    );
  } catch (error) {
    console.warn(
      `[run-monitor] run ${ctx.runId.slice(0, 8)} — runner resume could not be sent: ${(error as Error).message}`,
    );
    return;
  }
  if (delivery === 'not-attempted') {
    console.warn(
      `[run-monitor] run ${ctx.runId.slice(0, 8)} — runner resume not delivered (${delivery}); the worker may still be waiting on its failed turn`,
    );
    return;
  }
  ctx.snapshots.push({ timestamp: new Date().toISOString(), trigger: 'nudge' });
}

export async function observeUntilRunnerAvailable(
  ctx: MonitorLoopContext,
  observe: () => Promise<AgentLiveStatus>,
): Promise<AgentLiveStatus | 'aborted'> {
  for (;;) {
    try {
      return await observe();
    } catch (error) {
      if (error instanceof RunnerContextTooLargeError) {
        console.log(
          `[run-monitor] run ${ctx.runId.slice(0, 8)} — provider rejected request (${CONTEXT_TOO_LARGE_ERROR_CODE}); blocking immediately without nudging: ${error.message}`,
        );
        ctx.snapshots.push({ timestamp: new Date().toISOString(), trigger: 'decision' });
        await createMonitorDecision(
          ctx,
          ctx.runId,
          MONITOR_CONTEXT_TOO_LARGE_REASON,
          `${error.message}\n\nThe current worker session context exceeds the provider request size limit, so further turns or nudges in this session will keep failing. Replay with a fresh session to continue the task on a clean context, or abort the run.`,
          contextTooLargeDecisionActions(),
          undefined,
          {
            context: {
              blockedReason: CONTEXT_TOO_LARGE_ERROR_CODE,
              errorCode: CONTEXT_TOO_LARGE_ERROR_CODE,
              detail: error.message,
            },
            blockedError: `${CONTEXT_TOO_LARGE_ERROR_CODE}: ${error.message}`,
          },
        );
        // Never deliver a stuck or resume nudge into an oversized 413 session.
        // Operator resolution triggers either fresh-session dispatch replay or abort.
        return 'aborted';
      }
      if (!(error instanceof RunnerExecutionError)) throw error;
      if (error.observedAt !== undefined && error.observedAt === ctx.answeredFailureAt)
        return 'working';
      console.log(
        `[run-monitor] run ${ctx.runId.slice(0, 8)} — runner failed its turn; blocking instead of failing: ${error.message}`,
      );
      const quota = error instanceof RunnerQuotaExhaustedError ? error : undefined;
      const actionId = await createRunnerUnavailableDecision(ctx, error.message, quota);
      if (actionId === 'abort') return 'aborted';
      // Continue on an unfinished switch tries it again; its worker is stopped until then.
      if (actionId === ACCOUNT_SWITCHED || (quota && hasPendingAccountSwitch(ctx))) continue;
      await deliverRunnerResume(ctx, error.message, error.observedAt);
      ctx.answeredFailureAt = error.observedAt;
    }
  }
}
