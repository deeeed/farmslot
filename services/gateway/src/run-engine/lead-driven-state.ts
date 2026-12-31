// ADR-088: whose turn it is on a lead-driven run. Pure transitions over the stored state.
import {
  type LeadDrivenRunState,
  leadDrivenState,
  type Run,
  type RunWaitingOn,
} from '@farmslot/protocol';

type State = Partial<LeadDrivenRunState>;

/** What a read of the worker's session says about its turns. */
export interface ObservedWorker {
  state: string;
  queuedCount?: number;
  lastTurnStartedAt?: string;
  /** Turns the host has seen complete. Absent from older hosts. */
  turnCount?: number;
}

/** Input its host has taken starts a turn, or shows as queued, well within this. */
const INPUT_TTL_MS = 2 * 60_000;
const REMEMBERED_STEERS = 100;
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
  input: { speaker: string; sessionId?: string },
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
  };
}

export function afterSteer(state: State, commandId: string): State {
  const { steerIds = [], steerCount = 0 } = state;
  if (steerIds.includes(commandId)) return state;
  return {
    ...state,
    steerIds: [...steerIds, commandId].slice(-REMEMBERED_STEERS),
    steerCount: steerCount + 1,
  };
}

/** Counts the turns that ended by this observation: the one seen running, and the last one. */
function countEndedTurns(state: State, turn: string | undefined, running: boolean): State {
  const { openTurnId, lastTurnId = '' } = state;
  const ended = [
    ...(openTurnId && openTurnId !== turn ? [openTurnId] : []),
    ...(turn && !running ? [turn] : []),
  ].filter((id) => id > lastTurnId);
  const open = running ? turn : undefined;
  if (!ended.length && open === openTurnId) return state;
  return {
    ...state,
    openTurnId: open,
    ...(ended.length
      ? { lastTurnId: ended.at(-1), turnCount: (state.turnCount ?? 0) + ended.length }
      : {}),
  };
}

export function afterWorkerObservation(
  state: State,
  worker: ObservedWorker,
  pendingRequests: number,
  now = Date.now(),
): State {
  const running = pendingRequests > 0 || worker.state === 'running';
  // A stopped worker belongs to run recovery, which decides who acts next.
  if (!running && worker.state !== 'idle') return state;
  // A turn is named by when it started, so an older name is an answer that arrived late.
  const turn = worker.lastTurnStartedAt;
  if (turn && turn < (state.openTurnId ?? state.lastTurnId ?? '')) return state;
  const seen = countEndedTurns(state, turn, running);
  // Short turns can start and end between two reads; the host counted those too.
  const missed = (worker.turnCount ?? 0) > (seen.turnCount ?? 0);
  const next = missed ? { ...seen, turnCount: worker.turnCount } : seen;
  if (pendingRequests > 0) return waitingOn(next, 'lead', now);
  // Queued input starts the next turn at once.
  if (running || worker.queuedCount) return waitingOn(next, 'worker', now);
  if (next.lastTurnId !== state.lastTurnId) return waitingOn(next, 'lead', now);
  const early = now - Date.parse(state.waitingSince ?? '') < INPUT_TTL_MS;
  return state.waitingOn === 'worker' && early ? next : waitingOn(next, 'lead', now);
}

/** The run itself already ended, or resumed with its PR, as the recorded close asked. */
export function leadCloseEndedRun(run: Run): boolean {
  if (leadDrivenState(run)?.close?.outcome !== 'pr') return run.status === 'done';
  return Boolean(
    run.engineState?.interactiveDev?.terminalActions?.some(
      ({ action }) => action === 'link-pr-and-ci-watch',
    ),
  );
}

/** A close stopped halfway. Its worker is gone, and moving on would free a checkout with work in it. */
export function leadCloseInterrupted(run: Run): boolean {
  const state = leadDrivenState(run);
  return Boolean(state?.closeStartedAt && !state.close?.closedAt && !leadCloseEndedRun(run));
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
