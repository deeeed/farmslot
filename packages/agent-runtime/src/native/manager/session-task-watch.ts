// Reports changes of an attached task's files. `mark` can run while its chat is idle, when no
// session event would tell clients that the checklist moved (ADR-080 A5.2).
import { watch } from 'node:fs';

import { commitSessionsRevision } from './journal.js';
import type { ManagerState } from './types.js';

/** One `mark` writes several files. */
const SETTLE_MS = 200;
const stops = new WeakMap<ManagerState['sessions'], Map<string, () => void>>();

export function stopSessionTaskWatch(state: ManagerState, sessionId: string): void {
  const open = stops.get(state.sessions);
  open?.get(sessionId)?.();
  open?.delete(sessionId);
}

/** Watches the task the starting runner got, in place of the one its predecessor had. */
export function watchSessionTask(
  state: ManagerState,
  sessionId: string,
  taskDir: string | undefined,
): void {
  stopSessionTaskWatch(state, sessionId);
  if (!taskDir) return;
  // Without a watch, progress shows with the chat's next event. That is no reason to stop a chat,
  // and an error thrown from a callback here would stop every chat of this host.
  const unwatched = (error: unknown) => {
    console.warn(`[session-task] ${sessionId} is not watched: ${String(error)}`);
    stopSessionTaskWatch(state, sessionId);
  };
  let settling: NodeJS.Timeout | undefined;
  const report = () => {
    settling = undefined;
    try {
      commitSessionsRevision(state);
    } catch (error) {
      unwatched(error);
    }
  };
  try {
    const watcher = watch(taskDir, { recursive: true, persistent: false }, () => {
      settling ??= setTimeout(report, SETTLE_MS).unref();
    });
    watcher.on('error', unwatched);
    const open = stops.get(state.sessions) ?? new Map<string, () => void>();
    stops.set(state.sessions, open);
    open.set(sessionId, () => {
      clearTimeout(settling);
      watcher.close();
    });
  } catch (error) {
    unwatched(error);
  }
}
