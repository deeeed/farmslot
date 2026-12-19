// ADR-080 A4.1 on the gateway: routes a task attach to the execution node, and keeps the last
// progress that node reported so workbench rows never wait on it. The files stay on the node.
import {
  Methods,
  NATIVE_SESSION_TASK_STATUS,
  type NativeSessionTaskAttachResult,
  type NativeSessionTaskProgress,
  nativeSessionTaskProgress,
  type NativeSessionTaskStatus,
  normalizeNativeSessionTaskAttach,
  type Principal,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { nativeSessionRoute } from '../methods/native-session.js';
import {
  onAnyNativeSessionChange,
  publishNativeSessionChange,
} from '../resources/native-session-changes.js';
import { resourceRevisions } from '../resources/revisions.js';
import { routeNativeExecution } from '../runners/native/node.js';

import { ownedSessionRecord } from './owned-session-record.js';
import { saveSessionLinks, sessionLinks } from './session-links.js';
import type { SessionLinksRecord, SessionRef } from './session-links-store.js';

export interface SessionTaskRead {
  task: NativeSessionTaskStatus | null;
  bound: boolean;
}

/** One refresh per node and owner in this window, however many changes arrive. */
const REFRESH_DELAY_MS = 1_000;

function sameProgress(
  a: NativeSessionTaskProgress | undefined,
  b: NativeSessionTaskProgress | undefined,
): boolean {
  const comparable = (task: NativeSessionTaskProgress | undefined) =>
    JSON.stringify(task && { ...task, observedAt: '' });
  return comparable(a) === comparable(b);
}

/** Saves what the node reported, onto the record as it is now, and only when it changed. */
function noteSessionTask(ref: SessionRef, owner: string, task: NativeSessionTaskStatus | null) {
  const record = sessionLinks().store.get(ref);
  if (!record || record.ownerPrincipalId !== owner) return;
  const next = task ? nativeSessionTaskProgress(task) : undefined;
  if (sameProgress(record.task, next)) return;
  const { task: _previous, ...rest } = record;
  saveSessionLinks({ ...rest, ...(next ? { task: next } : {}) });
  resourceRevisions.advance({
    family: 'progress',
    nodeId: ref.executionNodeId,
    sessionId: ref.sessionId,
  });
}

/** Reads the task files now, as the session's owner. */
export async function readNativeSessionTask(record: SessionLinksRecord): Promise<SessionTaskRead> {
  const { executionNodeId, sessionId, ownerPrincipalId } = record;
  const read = (await routeNativeExecution(ownerPrincipalId, NATIVE_SESSION_TASK_STATUS, {
    executionNodeId,
    sessionId,
  })) as SessionTaskRead;
  noteSessionTask({ executionNodeId, sessionId }, ownerPrincipalId, read.task);
  return read;
}

export async function attachNativeSessionTask(
  value: unknown,
  principal: Principal,
  emit: (event: string, payload: unknown) => void,
): Promise<NativeSessionTaskAttachResult> {
  const parsed = normalizeNativeSessionTaskAttach(value);
  if (!parsed.ok) throw new GatewayMethodError('INVALID_PARAMS', parsed.error);
  const { sessionId, executionNodeId } = parsed.value;
  const ref = { executionNodeId, sessionId };
  const { owner } = await ownedSessionRecord(ref, principal, emit);
  // This route re-reads the session and refuses a run's worker before the node writes anything.
  const { task, bound } = (await nativeSessionRoute(
    Methods.NATIVE_SESSION_TASK_ATTACH,
    parsed.value,
    principal,
    emit,
  )) as SessionTaskRead;
  if (!task) throw new GatewayMethodError('NATIVE_SESSION_ERROR', 'The node attached no task');
  noteSessionTask(ref, owner, task);
  publishNativeSessionChange(executionNodeId, owner);
  return { sessionId, executionNodeId, bound, task };
}

const pending = new Map<string, NodeJS.Timeout>();

async function refreshNodeTasks(nodeId: string, owner: string): Promise<void> {
  const records = sessionLinks()
    .store.all()
    .filter(
      (record) =>
        record.task &&
        record.state !== 'closed' &&
        record.executionNodeId === nodeId &&
        record.ownerPrincipalId === owner,
    );
  const reads = await Promise.allSettled(records.map(readNativeSessionTask));
  for (const read of reads)
    // The row keeps its last progress and its `observedAt`; the next change reads again.
    if (read.status === 'rejected')
      console.warn(`[session-task] progress of ${nodeId} not refreshed: ${String(read.reason)}`);
}

/** `mark` runs inside the chat, so a change of that chat is when its progress may have moved. */
export function watchNativeSessionTasks(): () => void {
  const stop = onAnyNativeSessionChange((nodeId, owner) => {
    const key = JSON.stringify([nodeId, owner]);
    if (pending.has(key)) return;
    const timer = setTimeout(() => {
      pending.delete(key);
      void refreshNodeTasks(nodeId, owner);
    }, REFRESH_DELAY_MS);
    timer.unref();
    pending.set(key, timer);
  });
  return () => {
    stop();
    for (const timer of pending.values()) clearTimeout(timer);
    pending.clear();
  };
}
