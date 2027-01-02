import { formatDuration } from '../format.js';
import type { NativeSessionSummary } from '../rpc/native-session.js';
import {
  type NativeSessionObservableWork,
  nativeSessionObservableWorkView,
} from '../rpc/native-session-observable-work.js';
import { nativeSessionHasPendingRequest } from '../rpc/native-session-supervision.js';
import type { NativeSessionWatch } from '../rpc/native-session-watches.js';

/** What Live Plan and `farmslot chat children` read of a session in a Lead's tree. */
export type ChildLaneSession = Pick<NativeSessionSummary, 'id' | 'executionNodeId' | 'state'> &
  Partial<
    Pick<
      NativeSessionSummary,
      | 'name'
      | 'hierarchy'
      | 'observableWork'
      | 'lastTurnEndedAt'
      | 'pendingRequestSince'
      | 'queuedCount'
    >
  >;

/** One open session below a Lead, with the progress it reports itself. */
export interface ChildLane {
  sessionId: string;
  executionNodeId: string;
  parentSessionId: string;
  name: string;
  state: NativeSessionSummary['state'];
  /** An approval, a question or the unit's own question waits for an answer. */
  needsAnswer: boolean;
  /** Its `farmslot work` unit, absent when it reports none. */
  work?: Pick<NativeSessionObservableWork, 'title' | 'state' | 'done' | 'total'> & {
    /** The current or next step while the unit is open, else its title. */
    step: string;
  };
  idleSince?: string;
  idleMs?: number;
  /** Active gateway watches that will wake it. Absent when the gateway did not say. */
  watches?: NativeSessionWatch[];
}

const ENDED = new Set<ChildLaneSession['state']>(['closing', 'closed']);

/** Sessions in the tree rooted at `rootSessionId` (root included), following `hierarchy`. */
export function livePlanSessionTree<T extends ChildLaneSession>(
  sessions: readonly T[],
  rootSessionId: string,
): T[] {
  const included = new Set([rootSessionId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const session of sessions) {
      const parent = session.hierarchy?.parentSessionId;
      if (!included.has(session.id) && parent && included.has(parent)) {
        included.add(session.id);
        grew = true;
      }
    }
  }
  return sessions.filter((session) => included.has(session.id));
}

export function sessionLaneName(session: ChildLaneSession): string {
  return session.name?.trim() || session.hierarchy?.laneLabel || session.id.slice(0, 8);
}

/** When an idle session stopped. A host's clock may run ahead of the reader's. */
export function laneIdle(
  { state, lastTurnEndedAt }: ChildLaneSession,
  nowMs: number,
): Pick<ChildLane, 'idleSince' | 'idleMs'> {
  const at = state === 'idle' && lastTurnEndedAt ? Date.parse(lastTurnEndedAt) : NaN;
  return Number.isFinite(at) ? { idleSince: lastTurnEndedAt, idleMs: Math.max(0, nowMs - at) } : {};
}

/** `42m`, `3h 5m`, or `<1m`. */
export const formatLaneIdle = (idleMs: number): string =>
  // Zero has no duration text of its own.
  formatDuration(Math.max(1, idleMs), { style: 'minutes' });

/** `idle 42m`, or `idle` for a session that never ran a turn or an older host. */
export function laneIdleLabel(session: ChildLaneSession, nowMs: number): string {
  const { idleMs } = laneIdle(session, nowMs);
  if (idleMs === undefined) return 'idle';
  return `idle ${formatLaneIdle(idleMs)}`;
}

/** `3/7 Fix the tests`, led by the unit's state unless it runs; empty without a unit. */
export function laneProgress(work: ChildLaneSession['observableWork']): string {
  if (!work) return '';
  const { counts, label, stateLabel } = nativeSessionObservableWorkView(work);
  return [work.state === 'running' ? '' : stateLabel, [counts, label].filter(Boolean).join(' ')]
    .filter(Boolean)
    .join(' · ');
}

/**
 * The open sessions below `rootSessionId`, in list order. `watches` are the active ones of those
 * sessions (`native.session.watch.list` with `includeChildren`).
 */
export function childLanes(
  sessions: readonly ChildLaneSession[],
  rootSessionId: string,
  nowMs: number,
  watches?: readonly NativeSessionWatch[],
): ChildLane[] {
  const laneKey = (node: string, id: string) => `${node}\u0000${id}`;
  const watchesOf = new Map<string, NativeSessionWatch[]>();
  for (const watch of watches ?? []) {
    const key = laneKey(watch.executionNodeId, watch.sessionId);
    watchesOf.set(key, [...(watchesOf.get(key) ?? []), watch]);
  }
  return livePlanSessionTree(sessions, rootSessionId).flatMap((session) => {
    const { id, executionNodeId, state, hierarchy, observableWork: work } = session;
    if (id === rootSessionId || !hierarchy || ENDED.has(state)) return [];
    const counts = work?.total === undefined ? {} : { done: work.done ?? 0, total: work.total };
    return {
      sessionId: id,
      executionNodeId,
      parentSessionId: hierarchy.parentSessionId,
      name: sessionLaneName(session),
      state,
      needsAnswer: nativeSessionHasPendingRequest(session) || Boolean(work?.ask),
      ...(work
        ? {
            work: {
              title: work.title,
              state: work.state,
              ...counts,
              step: nativeSessionObservableWorkView(work).label,
            },
          }
        : {}),
      ...laneIdle(session, nowMs),
      ...(watches ? { watches: watchesOf.get(laneKey(executionNodeId, id)) ?? [] } : {}),
    };
  });
}
