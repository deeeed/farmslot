// Settled sessions replayed for reads go back to dormant once more recent ones are read.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { NativeWorkerHistory } from '../worker-history.js';

import { attachSessionLiveUsage } from './conversation-view.js';
import { dormantWindows, savedWindow } from './turn-window.js';
import {
  isSettledState,
  type ManagerState,
  NativeCommandReceipts,
  type SessionRecord,
} from './types.js';

/** Settled sessions replayed for a read, per manager, least recently read first. */
const hydratedSessions = new WeakMap<ManagerState, Set<SessionRecord>>();

export function hydratedOf(state: ManagerState): Set<SessionRecord> {
  let hydrated = hydratedSessions.get(state);
  if (!hydrated) hydratedSessions.set(state, (hydrated = new Set()));
  return hydrated;
}

/** Settled sessions kept replayed after a read; older ones go back to their journal. */
export const HYDRATED_SETTLED_SESSIONS = 8;

/** Nothing holds a settled session open: no runner, input, checkpoint or conversation listener. */
function evictable(state: ManagerState, record: SessionRecord): boolean {
  return (
    state.sessions.get(record.info.id) === record &&
    !state.archived.has(record) &&
    isSettledState(record.info, record.pendingRequests.size) &&
    !record.adapter &&
    !record.startup &&
    !record.sending &&
    !record.configuring &&
    !record.compacting &&
    !record.checkpoints &&
    !record.turnStart &&
    !record.turnEnd &&
    ![...record.conversations.values()].some((journal) => journal.listenerCount)
  );
}

/** Return a replayed settled session to the summary it started from; its journal has the rest. */
export function evictRecord(state: ManagerState, record: SessionRecord): void {
  const journal = join(state.root, `${record.info.id}.journal`);
  if (!existsSync(journal)) return;
  if (!record.info.workerManaged) dormantWindows.set(record, savedWindow(record));
  record.info = attachSessionLiveUsage(record.info, record.analytics);
  record.events = [];
  delete record.eventWindow;
  delete record.analytics;
  delete record.processes;
  record.conversations = new Map();
  record.commands = new NativeCommandReceipts();
  record.pendingRequests = new Map();
  record.workerHistory = new NativeWorkerHistory();
  state.persisted.delete(record);
  state.dormant.set(record, journal);
}

/** Keep the most recently read settled sessions replayed, at most `HYDRATED_SETTLED_SESSIONS`. */
export function keepHydrated(state: ManagerState, record: SessionRecord): void {
  const hydrated = hydratedOf(state);
  hydrated.delete(record);
  if (!isSettledState(record.info, record.pendingRequests.size)) return;
  hydrated.add(record);
  for (const candidate of [...hydrated]) {
    if (hydrated.size <= HYDRATED_SETTLED_SESSIONS) break;
    if (candidate === record) continue;
    const current =
      state.sessions.get(candidate.info.id) === candidate &&
      isSettledState(candidate.info, candidate.pendingRequests.size);
    if (!current) hydrated.delete(candidate);
    // One held open (say, by a viewer) stays listed, so a later read reconsiders it.
    else if (evictable(state, candidate)) {
      hydrated.delete(candidate);
      evictRecord(state, candidate);
    }
  }
}
