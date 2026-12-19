// Reports progress of an attached task. `mark` can run while its chat is idle, when no session
// event would tell clients that the checklist moved (ADR-080 A5.2).
import { type FSWatcher, watch } from 'node:fs';
import path from 'node:path';

import { SESSION_TASK_PROGRESS_FILES } from '../session-task-dir.js';

import { commitSessionsRevision } from './journal.js';
import type { ManagerState, SessionRecord } from './types.js';

/** One `mark` writes several files, and one commit tells clients about every chat of the host. */
const SETTLE_MS = 200;
const settling = new WeakMap<ManagerState, NodeJS.Timeout>();
const watchers = new WeakMap<SessionRecord, FSWatcher[]>();
/** A recursive watch on Linux misses every replacement of a file after the first; `mark` replaces. */
const FOLDERS = new Set([...SESSION_TASK_PROGRESS_FILES].map((file) => path.dirname(file)));

/** A resumed chat has a new record, so ending an old one never stops its successor's watch. */
export function stopSessionTaskWatch(record: SessionRecord): void {
  for (const watcher of watchers.get(record) ?? []) watcher.close();
  watchers.delete(record);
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
  const open: FSWatcher[] = [];
  watchers.set(record, open);
  try {
    for (const folder of FOLDERS) {
      const watcher = watch(path.join(taskDir, folder), { persistent: false }, (_event, file) => {
        if (!file || SESSION_TASK_PROGRESS_FILES.has(path.join(folder, file)))
          reportProgress(state);
      });
      watcher.on('error', unwatched);
      open.push(watcher);
    }
  } catch (error) {
    unwatched(error);
  }
}
