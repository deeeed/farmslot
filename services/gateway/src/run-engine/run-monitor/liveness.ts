// Worker liveness checks, startup wait, pane capture, and open-question probes.
import {
  type AgentRole,
  classifyContextTooLargeError,
  detectNativeSnapshotContextTooLarge,
  primaryRoleForFlow,
} from '@farmslot/protocol';

import { resolveAgentTarget, selectAgentContext } from '../../agents/contexts.js';
import { loadSlotVars } from '../../core/config.js';
import {
  captureMonitorTmuxPaneTail,
  defaultMonitorSlotExec,
  type MonitorSlotExec,
  readMonitorTmuxPanePid,
} from '../../host-services/monitor-slot-ops.js';
import {
  nativeWorkerLiveStatus,
  NativeWorkerUnboundError,
  readNativeWorkerSnapshot,
} from '../../runners/native/worker-control.js';
import { paneOpenQuestion } from '../../runners/pane-state-script.js';
import { getRunnerObservability, readRunnerTurnState } from '../../runners/registry.js';
import {
  RunnerContextTooLargeError,
  RunnerExecutionError,
} from '../../runners/runner-execution-error.js';
import { exhaustedSeatResetsAt } from '../../runners/runner-seats.js';
import { probeRunnerDescendantPid } from '../../runners/session-process.js';
import { getRun } from '../../runs/store.js';
import { recordObservabilityLiveUsage } from '../../runtime/live-session-usage.js';
import { nativePendingRequestText } from '../worker-question.js';

import { assertNativeWorkerQuota, assertNoPendingAccountSwitch } from './native-quota.js';
import { type AgentLiveStatus, type HandoffQuestionProbe, sleep } from './types.js';

export interface MonitorLivenessReaders {
  turn: typeof readRunnerTurnState;
  native: typeof readNativeWorkerSnapshot;
  slot: typeof loadSlotVars;
  target: typeof resolveAgentTarget;
  exec: MonitorSlotExec;
  process: typeof probeRunnerDescendantPid;
  quotaReset: typeof exhaustedSeatResetsAt;
}

/** A live worker can wait between turns without completing its task. */
export async function checkAgentLive(
  slotId: string,
  runner?: string | null,
  runId?: string,
  role?: AgentRole,
  contextId?: string,
  readers: Partial<MonitorLivenessReaders> = {},
): Promise<AgentLiveStatus> {
  const source: MonitorLivenessReaders = {
    turn: readRunnerTurnState,
    native: readNativeWorkerSnapshot,
    slot: loadSlotVars,
    target: resolveAgentTarget,
    exec: defaultMonitorSlotExec,
    process: probeRunnerDescendantPid,
    quotaReset: exhaustedSeatResetsAt,
    ...readers,
  };
  try {
    if (runId && getRun(runId)?.transport === 'native') {
      assertNoPendingAccountSwitch(runId, role, contextId);
      const snapshot = await source.native(runId, role, contextId);
      const contextTooLarge = detectNativeSnapshotContextTooLarge(snapshot);
      if (contextTooLarge) {
        throw new RunnerContextTooLargeError(contextTooLarge.detail, contextTooLarge.observedAt);
      }
      await assertNativeWorkerQuota(runId, slotId, snapshot, role, contextId, source.quotaReset);
      return nativeWorkerLiveStatus(snapshot);
    }
    const vars = await source.slot(slotId);
    if (!vars.session) return 'idle';
    const session = (await source.target(slotId, { runId, role, contextId })).target;
    const turn = await source.turn(vars, session, runner ?? '');

    if (
      turn?.confidence === 'high' &&
      turn.source !== 'pane' &&
      turn.source !== 'unknown' &&
      turn.failure
    ) {
      const contextTooLarge = classifyContextTooLargeError({ text: turn.failure });
      if (contextTooLarge) {
        throw new RunnerContextTooLargeError(contextTooLarge.detail, turn.observedAt);
      }
      // A dropped model connection ends the turn, not the worker: the waiting and stuck nudges
      // continue it (F328). Without the runner's transport classification it is genuine.
      if (turn.failureKind !== 'transport')
        throw new RunnerExecutionError(turn.failure, turn.observedAt);
    }
    if (runId) {
      const currentRun = getRun(runId);
      if (currentRun) {
        const currentContext = selectAgentContext(currentRun, { role, contextId });
        if (turn?.liveUsage) {
          recordObservabilityLiveUsage(runId, currentContext, turn);
        }
        const { captureRunnerReasoningReceipt } =
          await import('../../runners/reasoning-receipt.js');
        await captureRunnerReasoningReceipt(currentRun, currentContext, vars);
      }
    }
    const r = await readMonitorTmuxPanePid(vars, session, source.exec);
    if (r.exitCode !== 0) return 'unknown';
    const panePid = r.stdout.trim();
    if (!panePid) return 'no-tmux';
    const process = await source.process(vars, panePid, runner);
    return process.state === 'present'
      ? 'working'
      : process.state === 'absent'
        ? 'idle'
        : 'unknown';
  } catch (err) {
    if (err instanceof RunnerExecutionError) throw err;
    // A native context with no session binding yet (e.g. failure during prepare
    // before launch) or an already-released binding has no live worker process.
    if (err instanceof NativeWorkerUnboundError) return 'idle';
    console.warn(
      `[run-monitor] live agent check failed for slot=${slotId} run=${runId?.slice(0, 8) ?? '-'} role=${role ?? '-'}: ${(err as Error).message}`,
    );
    return 'unknown';
  }
}

/** The host stop that ended a worker; its live status when that changed since it was found gone. */
export type NativeHostLoss = { stoppedAt: string } | 'working' | 'unknown' | null;

/** Whether the host's stop ended this run's worker. */
export async function readNativeHostLoss(
  runId: string,
  role?: AgentRole,
  contextId?: string,
): Promise<NativeHostLoss> {
  if (getRun(runId)?.transport !== 'native') return null;
  try {
    const snapshot = await readNativeWorkerSnapshot(runId, role, contextId, {
      failurePolicy: 'observe',
    });
    const status = nativeWorkerLiveStatus(snapshot);
    if (status !== 'idle') return status;
    const stoppedAt = snapshot.session.hostStoppedAt;
    return stoppedAt ? { stoppedAt } : null;
  } catch (error) {
    // No session was ever bound, so no host can have lost one.
    if (error instanceof NativeWorkerUnboundError) return null;
    throw error;
  }
}

export async function waitForWorkerStart(
  slotId: string,
  runner?: string | null,
  timeoutMs = 10_000,
  runId?: string,
  role?: AgentRole,
  contextId?: string,
): Promise<AgentLiveStatus> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus: AgentLiveStatus = 'idle';
  while (Date.now() < deadline) {
    lastStatus = await checkAgentLive(slotId, runner, runId, role, contextId);
    if (lastStatus === 'working') return lastStatus;
    await sleep(500);
  }
  return lastStatus;
}

export async function capturePaneContent(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  runId?: string,
  role?: AgentRole,
  contextId?: string,
): Promise<string> {
  const session = (await resolveAgentTarget(vars.slotId, { runId, role, contextId })).target;
  return captureMonitorTmuxPaneTail(vars, session);
}

/** The question the worker is waiting on now, or null. */
export async function readOpenWorkerQuestion(
  runId: string,
  slotId: string,
  role?: AgentRole,
  contextId?: string,
): Promise<string | null> {
  if (getRun(runId)?.transport === 'native')
    return nativePendingRequestText(
      (await readNativeWorkerSnapshot(runId, role, contextId)).pendingRequests,
    );
  const vars = await loadSlotVars(slotId);
  const target = await resolveAgentTarget(slotId, { runId, role, contextId });
  const reader = getRunnerObservability(
    target.runner ?? getRun(runId)?.metrics.runner,
  )?.getPendingQuestion;
  if (reader) {
    const reading = await reader(vars, target.target);
    if (!reading) throw new Error('worker question state is unavailable');
    if (reading.value !== null) return reading.value;
  }
  const pane = await capturePaneContent(vars, runId, role, contextId);
  // A live runner pane always renders something; an empty capture is unreadable, not answered.
  if (!pane.trim()) throw new Error('worker pane capture is empty');
  return paneOpenQuestion(pane);
}

const NATIVE_QUESTION_PROBE_MAX_POLL_MS = 5_000;

/** Reports whether the worker's question is still open, for the handoff watcher. */
export function workerQuestionProbe(
  runId: string,
  slotId: string,
  pollMs: number,
  read: typeof readOpenWorkerQuestion = readOpenWorkerQuestion,
): HandoffQuestionProbe {
  const effectivePollMs =
    getRun(runId)?.transport === 'native'
      ? Math.min(pollMs, NATIVE_QUESTION_PROBE_MAX_POLL_MS)
      : pollMs;
  return {
    pollMs: effectivePollMs,
    open: async () => {
      const run = getRun(runId);
      const ctx = run && selectAgentContext(run, { role: primaryRoleForFlow(run.flowType) });
      return (await read(runId, slotId, ctx?.role, ctx?.id)) !== null;
    },
  };
}
