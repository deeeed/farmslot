// ADR-088: whose turn it is on a lead-driven run. Pure transitions over the stored state.
import type { LeadDrivenRunState, RunWaitingOn } from '@farmslot/protocol';

type State = Partial<LeadDrivenRunState>;

/** What a read of the worker's session says about its turns. */
export interface ObservedWorker {
  state: string;
  queuedCount?: number;
  lastTurnStartedAt?: string;
}

/** Input its host has taken starts a turn, or shows as queued, well within this. */
const INPUT_TTL_MS = 2 * 60_000;
export const LEAD_REMINDER_MS = 4 * 60 * 60_000;

function waitingOn(state: State, next: RunWaitingOn, now: number): State {
  if (state.waitingOn === next) return state;
  const waited = state.waitingOn === 'lead' ? now - Date.parse(state.waitingSince ?? '') : 0;
  return {
    ...state,
    waitingOn: next,
    waitingSince: new Date(now).toISOString(),
    leadWaitMs: (state.leadWaitMs ?? 0) + (Number.isFinite(waited) ? Math.max(0, waited) : 0),
    leadReminderAt: undefined,
  };
}

export function afterLeadInput(
  state: State,
  input: { speaker: string; sessionId?: string; steer?: boolean },
  now = Date.now(),
): State {
  const at = new Date(now).toISOString();
  return {
    // Input restarts the clock: a session read before the new turn starts must not end it.
    ...waitingOn(state, 'worker', now),
    waitingSince: at,
    lastSpeaker: {
      label: input.speaker,
      at,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    },
    ...(input.steer ? { steerCount: (state.steerCount ?? 0) + 1 } : {}),
  };
}

export function afterWorkerObservation(
  state: State,
  worker: ObservedWorker,
  pendingRequests: number,
  now = Date.now(),
): State {
  if (pendingRequests > 0) return waitingOn(state, 'lead', now);
  if (worker.state === 'running' || worker.queuedCount) return waitingOn(state, 'worker', now);
  // A stopped worker belongs to run recovery, which decides who acts next.
  if (worker.state !== 'idle') return state;
  const turn = worker.lastTurnStartedAt;
  if (turn && turn !== state.lastTurnId)
    return {
      ...waitingOn(state, 'lead', now),
      lastTurnId: turn,
      turnCount: (state.turnCount ?? 0) + 1,
    };
  const early = now - Date.parse(state.waitingSince ?? '') < INPUT_TTL_MS;
  return state.waitingOn === 'worker' && early ? state : waitingOn(state, 'lead', now);
}

/** Total time spent on the lead, the current wait included. */
export function leadWaitMs(state: State, now = Date.now()): number {
  const current =
    state.waitingOn === 'lead' ? Math.max(0, now - Date.parse(state.waitingSince ?? '')) : 0;
  return (state.leadWaitMs ?? 0) + (Number.isFinite(current) ? current : 0);
}

export function leadReminderDue(state: State, now = Date.now()): boolean {
  return (
    state.waitingOn === 'lead' &&
    !state.leadReminderAt &&
    now - Date.parse(state.waitingSince ?? '') >= LEAD_REMINDER_MS
  );
}
