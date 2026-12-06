// Interactive handoff auto-recovery watchers (fresh terminal signal & closed worker question).
import {
  primaryRoleForFlow,
  type Run,
  type RunDecision,
  type WorkerSignal,
} from '@farmslot/protocol';

import { selectAgentContext } from '../../agents/contexts.js';
import { getRun } from '../../runs/store.js';
import { onWorkerSignal } from '../../tasks/watcher.js';
import { normalizeWorkerSignal } from '../../tasks/worker-signals.js';
import { WORKER_QUESTION_CLOSED_ACTION } from '../worker-question.js';

import { type readOpenWorkerQuestion, workerQuestionProbe } from './liveness.js';
import { bindSignalToMonitorContext, isFreshTerminalHandoffSignal } from './signal-freshness.js';
import { readFreshTerminalSignalForRun } from './signals.js';
import {
  type FreshnessRunContext,
  HANDOFF_AUTO_RECOVERY_POLL_MS,
  HANDOFF_AUTO_RESOLVE_ACTION,
  type HandoffQuestionProbe,
  type MonitorContextIdentity,
} from './types.js';

/**
 * Auto-resolution gate for a pending interactive_handoff. When `signal` is a fresh
 * terminal signal matching the monitor context, stamps the auto-resolution onto the
 * decision context and returns true (the caller then resolves the decision). Stale
 * terminal signals and non-terminal signals (`status: running`) return false and
 * leave the decision untouched. Pure aside from the passed-in `nowIso`.
 */
export function applyHandoffAutoResolution(
  run: FreshnessRunContext,
  decision: Pick<RunDecision, 'context'>,
  signal: WorkerSignal,
  monitorContext?: MonitorContextIdentity | null,
  nowIso: string = new Date().toISOString(),
): boolean {
  if (!isFreshTerminalHandoffSignal(run, signal, monitorContext)) return false;
  const bound = bindSignalToMonitorContext(signal, monitorContext);
  decision.context = {
    ...decision.context,
    autoResolved: true,
    autoResolvedBy: 'terminal-signal',
    autoResolvedAt: nowIso,
    autoResolvedStatus: bound.status,
  };
  return true;
}

/**
 * A watcher can outlive its decision when the operator resolves the handoff
 * manually and no fresh terminal signal ever arrives (consider() then never
 * runs). Both delivery paths check this FIRST so a dead decision disarms the
 * watcher on the next push event or poll tick instead of leaking the interval
 * and subscription until process exit. Exported for tests.
 */
export function handoffDecisionStillPending(runId: string, decisionId: string): boolean {
  const decision = getRun(runId)?.decisions.find((d) => d.id === decisionId);
  return Boolean(decision && !decision.resolvedAt);
}

function startQuestionClosePoller(
  runId: string,
  decisionId: string,
  question: HandoffQuestionProbe,
  isSettled: () => boolean,
  cleanup: () => void,
  resolve: (actionId: string) => void,
): ReturnType<typeof setInterval> {
  // A question handoff ends when the worker's question closes. An unreadable
  // pane or session keeps it open.
  let probing = false;
  let probeFailureLogged = false;
  return setInterval(() => {
    if (isSettled() || probing) return;
    probing = true;
    void question
      .open()
      .catch((err: unknown) => {
        if (!probeFailureLogged)
          console.warn(
            `[run-monitor] run ${runId.slice(0, 8)} — worker question probe failed; keeping the handoff open: ${(err as Error).message}`,
          );
        probeFailureLogged = true;
        return true;
      })
      .then((open) => {
        probing = false;
        if (open || isSettled()) return;
        if (!handoffDecisionStillPending(runId, decisionId)) {
          cleanup();
          return;
        }
        cleanup();
        console.log(
          `[run-monitor] run ${runId.slice(0, 8)} — worker question closed; resuming monitoring`,
        );
        resolve(WORKER_QUESTION_CLOSED_ACTION);
      });
  }, question.pollMs);
}

function startHandoffSignalFallbackPoller(
  runId: string,
  slotId: string,
  decisionId: string,
  isSettled: () => boolean,
  cleanup: () => void,
  consider: (signal: WorkerSignal) => void,
): ReturnType<typeof setInterval> {
  // Fallback poll — the task-watcher push can miss a write and the operator hold may
  // outlive the watcher, so re-read the file directly on the monitor's poll cadence.
  return setInterval(() => {
    void (async () => {
      if (isSettled()) return;
      if (!handoffDecisionStillPending(runId, decisionId)) {
        cleanup();
        return;
      }
      try {
        const signal = await readFreshTerminalSignalForRun(runId, slotId);
        if (signal) consider(signal);
      } catch (err) {
        // A failed probe must not become an unhandled rejection (which can
        // kill the gateway); the poll retries on the next tick and the
        // operator path stays available, so warn-and-continue is safe.
        console.warn(
          `[run-monitor] run ${runId.slice(0, 8)} — handoff auto-recovery poll failed: ${(err as Error).message}`,
        );
      }
    })();
  }, HANDOFF_AUTO_RECOVERY_POLL_MS);
}

/**
 * While an interactive_handoff decision is pending, watch the run's signal file. A
 * fresh terminal signal (same freshness rule as the signal-written action) resolves
 * the decision as `signal-written` and records the auto-resolution on the decision,
 * so the run resumes without an operator round-trip. Returns a disarm cleanup.
 */
export function armInteractiveHandoffAutoRecovery(
  runId: string,
  slotId: string,
  decision: RunDecision,
  resolve: (actionId: string) => void,
  question?: HandoffQuestionProbe,
): () => void {
  let settled = false;
  let poll: ReturnType<typeof setInterval> | undefined;
  let questionPoll: ReturnType<typeof setInterval> | undefined;
  let unsub: (() => void) | undefined;

  const isSettled = (): boolean => settled;
  const cleanup = (): void => {
    settled = true;
    unsub?.();
    if (poll) clearInterval(poll);
    if (questionPoll) clearInterval(questionPoll);
  };

  if (question) {
    questionPoll = startQuestionClosePoller(
      runId,
      decision.id,
      question,
      isSettled,
      cleanup,
      resolve,
    );
  }

  const consider = (signal: WorkerSignal): void => {
    if (settled) return;
    const latestRun = getRun(runId);
    if (!latestRun) return;
    // Re-read the decision from the store: after a manual resolve this
    // watcher is stale (its disposer may have been lost across a restart),
    // so disarm instead of stamping an already-resolved decision.
    const liveDecision = latestRun.decisions.find((d) => d.id === decision.id);
    if (!liveDecision || liveDecision.resolvedAt) {
      cleanup();
      return;
    }
    const ctx = selectAgentContext(latestRun, { role: primaryRoleForFlow(latestRun.flowType) });
    if (applyHandoffAutoResolution(latestRun, liveDecision, signal, ctx)) {
      cleanup();
      console.log(
        `[run-monitor] run ${runId.slice(0, 8)} — interactive handoff auto-resolved by fresh terminal signal (status=${signal.status})`,
      );
      resolve(HANDOFF_AUTO_RESOLVE_ACTION);
    }
  };

  const handlePush = (sigSlotId: string, sigRunId: string | null, ws: WorkerSignal): void => {
    if (settled) return;
    if (!handoffDecisionStillPending(runId, decision.id)) {
      cleanup();
      return;
    }
    if (sigSlotId !== slotId) return;
    if (sigRunId && sigRunId !== runId) return;
    const normalized = normalizeWorkerSignal(ws);
    if (!normalized.ok) return;
    // A watcher push is only a wake-up. Re-read the durable signal through
    // the same freshness + artifact-contract probe as the normal monitor;
    // otherwise an invalid terminal push could auto-resolve the handoff that
    // was created specifically because its artifacts were rejected.
    void readFreshTerminalSignalForRun(runId, slotId)
      .then((signal) => {
        if (signal) consider(signal);
      })
      .catch((err) => {
        console.warn(
          `[run-monitor] run ${runId.slice(0, 8)} — handoff push verification failed: ${(err as Error).message}`,
        );
      });
  };
  unsub = onWorkerSignal(handlePush);
  poll = startHandoffSignalFallbackPoller(runId, slotId, decision.id, isSettled, cleanup, consider);

  return cleanup;
}

/**
 * Restart path: the engine promise that owned a pending interactive_handoff
 * died with the previous gateway process, taking its auto-recovery watcher
 * with it. Recovery re-arms the watcher here. Resolution cannot use the dead
 * promise's resolver, so it routes through the injected decision resolver
 * (the public resolve path), whose restart fallback resumes the pipeline.
 */
export function rearmInteractiveHandoffAutoRecovery(
  run: Run,
  resolveDecision: (runId: string, decisionId: string, actionId: string) => Promise<void>,
  readers: { question?: typeof readOpenWorkerQuestion; pollMs?: number } = {},
): (() => void) | undefined {
  const slotId = run.slotId;
  if (!slotId) return undefined;
  const decision = run.decisions.find(
    (d) => !d.resolvedAt && d.type === 'monitor_interactive_handoff',
  );
  if (!decision) return undefined;
  const question =
    decision.context?.workerQuestion === true
      ? workerQuestionProbe(
          run.id,
          slotId,
          readers.pollMs ?? HANDOFF_AUTO_RECOVERY_POLL_MS,
          readers.question,
        )
      : undefined;
  return armInteractiveHandoffAutoRecovery(
    run.id,
    slotId,
    decision,
    (actionId) => {
      resolveDecision(run.id, decision.id, actionId).catch((err) => {
        // The watcher disarmed itself before this resolve ran, so a transient
        // failure (e.g. the signal file momentarily unreadable, or losing the
        // race to a concurrent operator resolve) would otherwise permanently
        // strand auto-recovery. Warn and re-arm: if the decision is already
        // resolved the re-arm declines, otherwise the next poll retries.
        console.warn(
          `[run-monitor] run ${run.id.slice(0, 8)} — auto-resolve of interactive handoff failed after restart: ${(err as Error).message}`,
        );
        const latest = getRun(run.id);
        if (latest) rearmInteractiveHandoffAutoRecovery(latest, resolveDecision, readers);
      });
    },
    question,
  );
}
