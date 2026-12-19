// Reports progress of an attached task. `mark` can run while its chat is idle, when no session
// event would tell clients that the checklist moved (ADR-080 A5.2).
import { watch } from 'node:fs';

import { SESSION_TASK_PROGRESS_FILES } from '../session-task-dir.js';

import { commitSessionsRevision } from './journal.js';
import type { ManagerState, SessionRecord } from './types.js';

/** One `mark` writes several files, and one commit tells clients about every chat of the host. */
const SETTLE_MS = 200;
const settling = new WeakMap<ManagerState, NodeJS.Timeout>();
const stops = new WeakMap<SessionRecord, () => void>();

/** A resumed chat has a new record, so ending an old one never stops its successor's watch. */
export function stopSessionTaskWatch(record: SessionRecord): void {
  stops.get(record)?.();
  stops.delete(record);
}

function reportProgress(state: ManagerState): void {
  if (settling.has(state)) return;
  const commit = () => {
    settling.delete(state);
    try {
      commitSessionsRevision(state);
    } catch (error) {
      // Thrown from a timer, this would stop every chat of the host. The next event reports it.
      console.warn(`[session-task] progress not reported: ${String(error)}`);
    }
  };
  settling.set(state, setTimeout(commit, SETTLE_MS).unref());
}

/** Watches the files `readSessionTask` reads, until the session of `record` ends. */
export function watchSessionTask(state: ManagerState, record: SessionRecord, taskDir: string) {
  stopSessionTaskWatch(record);
  // Without a watch, progress shows with the chat's next event: no reason to stop the chat.
  const unwatched = (error: unknown) => {
    console.warn(`[session-task] ${record.info.id} is not watched: ${String(error)}`);
    stopSessionTaskWatch(record);
  };
  try {
    const watcher = watch(taskDir, { recursive: true, persistent: false }, (_event, file) => {
      if (!file || SESSION_TASK_PROGRESS_FILES.has(file)) reportProgress(state);
    });
    watcher.on('error', unwatched);
    stops.set(record, () => watcher.close());
  } catch (error) {
    unwatched(error);
  }
}
