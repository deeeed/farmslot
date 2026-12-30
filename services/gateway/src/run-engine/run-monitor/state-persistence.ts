// Durable persistence for monitor windows, gate waits, startup recovery, and poll snapshots.
import { Events, type RunMonitorState } from '@farmslot/protocol';

import { getRun, persistRunNow, updateRun } from '../../runs/store.js';
import { initialBudgetDeliveryState } from '../budget-delivery-state.js';
import { emptyBudgetUsageSampleState } from '../budget-usage-sample.js';

import {
  restoreBudgetDeliveryForWindow,
  restoreBudgetUsageState,
  restoreStructuredProgressAtMs,
} from './budget-state.js';
import { budgetWindowIdOf, monitorWindowMatches } from './config.js';
import {
  broadcastMonitorEvent,
  mirrorMonitorStepProgress,
  structuredProgressMovedMinute,
} from './runtime.js';
import type { MonitorState } from './types.js';

/**
 * Reset the persisted monitor clock so a restart cannot immediately re-timeout.
 *
 * A new window starts with no gate wait behind it: the credit exists so that
 * answering a card does not shorten the window it was raised in, and carrying it
 * into the next window would make every later window longer by every card the
 * run has ever sat on.
 *
 * An open card's marker is kept. The wait did not end because the window turned
 * over, and a restart reads that marker to credit the slice nothing was
 * watching; recovery caps it to the window, so it cannot over-credit.
 *
 * `closedDecisionId` is the card this reset answers — an operator extending the
 * window from the card itself. That card's wait is over, so its marker goes;
 * any other open card's marker stays. Without this, extending a re-presented
 * handoff card that has no waiter left would leave a marker nothing will ever
 * clear, and the next restart would credit every minute since the extension.
 */
export function persistMonitorWindowStart(
  runId: string,
  startedAtMs: number = Date.now(),
  options: { closedDecisionId?: string } = {},
): void {
  const run = getRun(runId);
  if (!run) return;
  const startedAt = new Date(startedAtMs).toISOString();
  const prev = run.monitorState;
  const closesOpenWait =
    options.closedDecisionId !== undefined && prev?.gateWaitDecisionId === options.closedDecisionId;
  updateRun(runId, {
    monitorState: prev
      ? {
          ...prev,
          startedAt,
          budgetWindowId: budgetWindowIdOf(prev),
          gateWaitMs: 0,
          ...(closesOpenWait
            ? { gateWaitStartedAt: undefined, gateWaitDecisionId: undefined }
            : {}),
        }
      : {
          nudgeCount: run.metrics.nudgeCount,
          lastPollAt: startedAt,
          startedAt,
        },
  });
}

/**
 * Record that the monitor is waiting on a card, before it blocks on it.
 *
 * Written through to disk: the whole point of the marker is to survive a
 * process that does not come back, and `updateRun` alone only changes memory.
 */
export async function persistGateWaitStart(
  runId: string,
  waitingSinceMs: number,
  decisionId: string,
  options: { windowStartedAtMs?: number; generation?: number } = {},
): Promise<void> {
  const run = getRun(runId);
  if (!run) return;
  const { windowStartedAtMs, generation } = options;
  // A retired loop is about to be refused its card anyway (createBlockedDecision
  // checks the same generation), and a marker for a card that never appears is
  // a wait nothing will ever answer: the next restart would credit every minute
  // since it was written.
  if (generation !== undefined && (run.engineState?.generation ?? 0) !== generation) return;
  // A card can be raised before the first poll has persisted any monitor state
  // (a runner failure observed on the first observation). Returning here would
  // leave that wait unmarked, so the state is seeded instead.
  const prev = run.monitorState ?? {
    nudgeCount: run.metrics.nudgeCount,
    lastPollAt: new Date(windowStartedAtMs ?? waitingSinceMs).toISOString(),
    startedAt: new Date(windowStartedAtMs ?? waitingSinceMs).toISOString(),
  };
  updateRun(runId, {
    monitorState: {
      ...prev,
      gateWaitStartedAt: new Date(waitingSinceMs).toISOString(),
      gateWaitDecisionId: decisionId,
    },
  });
  await persistRunNow(getRun(runId)!, 'gate wait started');
}

/**
 * Store the accumulated wait and drop the open-card marker in ONE durable write.
 *
 * Clearing the marker first and leaving `gateWaitMs` to the next poll's persist
 * loses the credit to any restart in between — which is exactly the window the
 * marker exists to cover. Storing the total in the same write means a recovered
 * monitor either sees the marker (and credits the slice itself) or sees the
 * total that already includes it, never neither.
 */
export async function commitGateWait(
  runId: string,
  totalMs: number,
  options: { ownedDecisionId?: string; windowStartedAtMs?: number } = {},
): Promise<void> {
  const run = getRun(runId);
  if (!run) return;
  const { ownedDecisionId, windowStartedAtMs } = options;
  // No state means there is no marker to drop and no window to credit. Creating
  // one here wrote this caller's window back after a replay had cleared it —
  // including for a card that was refused and never appeared. Whoever owns the
  // run's monitor state creates it; settlement only amends it.
  const prev = run.monitorState;
  if (!prev) return;
  // Two separate questions, and conflating them left orphan markers behind.
  //
  // The MARKER belongs to a decision: only the wait that opened a card may drop
  // its marker, and it has to drop it wherever the window has gone since. A card
  // this loop raised and then had refused — a retired generation — would
  // otherwise leave a marker nothing answers, and the next restart would credit
  // every minute since it was written.
  //
  // The CREDIT belongs to a window: a replayed monitor that reset the clock owns
  // the accounting now, and this loop's total was measured against a window
  // nobody is in, so writing it would charge the new window for the old one's
  // cards. Within one window the credit only grows, so the larger total is live.
  const ownsMarker = ownedDecisionId === undefined || prev.gateWaitDecisionId === ownedDecisionId;
  const sameWindow = monitorWindowMatches(prev, windowStartedAtMs);
  const gateWaitMs = !sameWindow
    ? (prev.gateWaitMs ?? 0)
    : ownsMarker
      ? totalMs
      : Math.max(prev.gateWaitMs ?? 0, totalMs);
  const settled = ownsMarker ? { gateWaitStartedAt: undefined, gateWaitDecisionId: undefined } : {};
  const dropsMarker =
    ownsMarker && (prev.gateWaitStartedAt !== undefined || prev.gateWaitDecisionId !== undefined);
  if (prev.gateWaitMs === gateWaitMs && !dropsMarker) return;
  updateRun(runId, { monitorState: { ...prev, gateWaitMs, ...settled } });
  await persistRunNow(getRun(runId)!, 'gate wait settled');
}

/**
 * Recover gate-wait credit from a card that was still open when the previous
 * gateway process went down, committing the recovered slice durably.
 */
export async function recoverInterruptedGateWait(
  runId: string,
  persisted: RunMonitorState | undefined,
): Promise<number> {
  let gateWaitMs = persisted?.gateWaitMs ?? 0;
  const interruptedGateWaitAt = persisted?.gateWaitStartedAt
    ? Date.parse(persisted.gateWaitStartedAt)
    : Number.NaN;
  if (Number.isFinite(interruptedGateWaitAt)) {
    // Capped at the window itself: a marker written before the current window
    // (a clock stepped backwards between the two writes, then corrected) would
    // otherwise credit more than the window has elapsed and drive the timeout
    // check negative, so the run would never time out.
    const windowStartedAt = Date.parse(persisted?.startedAt ?? '') || Date.now();
    gateWaitMs += Math.min(
      Math.max(0, Date.now() - interruptedGateWaitAt),
      Math.max(0, Date.now() - windowStartedAt),
    );
    // Store the recovered slice before anything else can fail: another restart
    // in this window would otherwise drop it with the marker.
    await commitGateWait(runId, gateWaitMs, { ownedDecisionId: persisted?.gateWaitDecisionId });
  }
  return gateWaitMs;
}

/** Build the initial in-memory monitor state from persisted state or fresh defaults. */
export function buildInitialMonitorState(
  persisted: RunMonitorState | undefined,
  now: number,
): MonitorState {
  const restoredBudgetUsage = restoreBudgetUsageState(persisted?.budgetUsage);
  const budgetWindowId = budgetWindowIdOf(persisted) ?? new Date(now).toISOString();
  if (!persisted) {
    return {
      lastPaneHash: '',
      lastPaneChangeAt: now,
      lastStructuredProgressAt: now,
      lastStepCount: 0,
      startedAt: now,
      operatorWaitMs: 0,
      operatorResumedAt: 0,
      budgetWindowId,
      delivery: initialBudgetDeliveryState(),
      budgetUsage: emptyBudgetUsageSampleState(),
    };
  }
  return {
    lastPaneHash: persisted.lastPaneHash ?? '',
    lastPaneChangeAt: new Date(persisted.lastPollAt).getTime(),
    lastStructuredProgressAt: restoreStructuredProgressAtMs(persisted),
    lastStepCount: 0,
    startedAt: new Date(persisted.startedAt).getTime(),
    operatorWaitMs: persisted.operatorWaitMs ?? 0,
    operatorResumedAt: persisted.operatorResumedAt ? Date.parse(persisted.operatorResumedAt) : 0,
    hostLoss: persisted.hostLoss,
    budgetWindowId,
    delivery: restoreBudgetDeliveryForWindow(persisted, budgetWindowId),
    budgetUsage: restoredBudgetUsage,
  };
}

/**
 * Persist monitor state to Run after a poll iteration (survives gateway restart).
 * Generation- and window-fenced so a retiring loop cannot overwrite a replacement's accounting.
 */
export function persistMonitorStateSnapshot(
  runId: string,
  generation: number,
  state: MonitorState,
  gateWaitMs: number,
): void {
  const currentForPersist = getRun(runId);
  const ownsMonitorState =
    (currentForPersist?.engineState?.generation ?? 0) === generation &&
    (!currentForPersist?.monitorState ||
      (monitorWindowMatches(currentForPersist.monitorState, state.startedAt) &&
        budgetWindowIdOf(currentForPersist.monitorState) === state.budgetWindowId));
  if (!currentForPersist || !ownsMonitorState) return;

  const structuredProgressAt = new Date(state.lastStructuredProgressAt).toISOString();
  const announceProgress = structuredProgressMovedMinute(
    currentForPersist.monitorState?.lastStructuredProgressAt,
    structuredProgressAt,
  );
  const prev = currentForPersist.monitorState;
  updateRun(runId, {
    monitorState: {
      nudgeCount: currentForPersist.metrics.nudgeCount,
      lastPollAt: new Date().toISOString(),
      startedAt: new Date(state.startedAt).toISOString(),
      budgetWindowId: state.budgetWindowId,
      lastPaneHash: state.lastPaneHash,
      lastStructuredProgressAt: structuredProgressAt,
      operatorWaitMs: state.operatorWaitMs,
      gateWaitMs: Math.max(gateWaitMs, prev?.gateWaitMs ?? 0),
      ...(prev?.gateWaitStartedAt
        ? {
            gateWaitStartedAt: prev.gateWaitStartedAt,
            ...(prev.gateWaitDecisionId ? { gateWaitDecisionId: prev.gateWaitDecisionId } : {}),
          }
        : {}),
      ...(state.operatorResumedAt
        ? { operatorResumedAt: new Date(state.operatorResumedAt).toISOString() }
        : {}),
      ...(state.hostLoss ? { hostLoss: state.hostLoss } : {}),
      ...(prev?.budgetDelivery
        ? {
            budgetDelivery: prev.budgetDelivery,
            budgetDeliveryWindow: prev.budgetDeliveryWindow ?? state.budgetWindowId,
          }
        : {}),
      budgetUsage: state.budgetUsage,
    },
  });
  // The monitor's own start seeds its stuck timer; it is not progress.
  if (state.lastStructuredProgressAt > state.startedAt) {
    mirrorMonitorStepProgress(currentForPersist, structuredProgressAt);
  }
  // The Runs list times worker progress from this; per-poll writes stay quiet.
  if (announceProgress) broadcastMonitorEvent(Events.RUN_UPDATED, { run: getRun(runId) });
}
