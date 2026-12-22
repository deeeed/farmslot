// terminal.ts — Terminal, worker terminal, and worker session history routes

import {
  Methods,
  type TerminalAttachmentCleanupParams,
  type TerminalAttachmentDeliverParams,
  type TerminalAttachmentUploadParams,
  type TerminalReinitParams,
  type TerminalResizeParams,
  type TerminalScrollParams,
  type TerminalSendParams,
  type TerminalSnapshotParams,
  type TerminalSubscribeParams,
  type TerminalWorkerInputParams,
  type TerminalWorkerResizeParams,
  type TerminalWorkerScrollParams,
  type TerminalWorkerSnapshotParams,
  type TerminalWorkerSubscribeParams,
  type TerminalWorkerUnsubscribeParams,
  type WorkerSessionHistoryGetParams,
  type WorkerSessionHistorySubscribeParams,
  type WorkerSessionHistoryUnsubscribeParams,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../../core/method-error.js';
import {
  resolveTerminalKey,
  terminalKey,
  terminalReinit,
  terminalResize,
  terminalScroll,
  terminalSend,
  terminalSnapshot,
  terminalSubscribe,
} from '../../methods/terminal.js';
import {
  terminalAttachmentCleanup,
  terminalAttachmentDeliver,
  terminalAttachmentUpload,
} from '../../methods/terminal-attachment.js';
import { withTerminalBackpressure } from '../../methods/terminal-frame.js';
import {
  terminalWorkerInput,
  terminalWorkerResize,
  terminalWorkerScroll,
  terminalWorkerSnapshot,
  terminalWorkerSubscribe,
  terminalWorkerUnsubscribeKey,
  unsubscribeWorkerTerminalPty,
} from '../../methods/terminal-worker.js';
import {
  workerSessionHistoryGet,
  workerSessionHistorySubscribe,
  workerSessionHistorySubscriptionKey,
} from '../../methods/worker-session-history.js';
import {
  hasPty,
  type PtyDataHandler,
  redrawPty,
  unsubscribePty,
} from '../../runtime/pty-stream.js';
import { unsubscribe as unsubscribeTerminalPoll } from '../../runtime/tmux-stream.js';
import { requireAuthenticatedSession } from '../../security/auth.js';
import { authorizeGatewayMethod } from '../../security/authorization.js';
import type { ClientState } from '../client-state.js';
import { createTerminalRedraws, redrawWithRetry } from '../terminal-redraw.js';
import {
  adoptWorkerTerminalSubscription,
  removeTerminalSubscriptionForKey,
  terminalKeysForSlot,
  terminalUnsubscribeKeysForRequest,
} from '../terminal-subscriptions.js';

import type { DomainRouteContext, DomainRouteTable } from './types.js';

/** Repaints for viewers that joined a running PTY (see createTerminalRedraws). */
const terminalRedraws = createTerminalRedraws<ClientState>((key) => {
  redrawWithRetry(
    () => redrawPty(key),
    () => hasPty(key),
  ).catch((error: unknown) => {
    // The live stream continues; this viewer's screen fills in with the next output.
    console.warn(`[terminal] redraw for a joining viewer failed key=${key}: ${String(error)}`);
  });
});

/**
 * One viewer's output, repainted after it skipped some. A repaint and its retries end with the
 * subscription, so they never close a connection that moved on to another terminal.
 */
function viewerOutput(ctx: DomainRouteContext, key: string, isCurrent: () => boolean) {
  let handler: PtyDataHandler | undefined;
  const watching = () => isCurrent() && hasPty(key, handler);
  const repaint = (): boolean => {
    if (!hasPty(key)) return false;
    redrawWithRetry(() => redrawPty(key), watching).catch((error: unknown) => {
      if (!watching()) return;
      // Its screen would stay wrong. A client that reconnects gets a new one.
      console.warn(`[terminal] repaint failed, closing the viewer key=${key}: ${String(error)}`);
      ctx.state.ws.close(1013, 'Terminal resync required');
    });
    return true;
  };
  return {
    emit: withTerminalBackpressure(ctx.emit, repaint),
    attached: (ptyHandler: PtyDataHandler | undefined) => void (handler = ptyHandler),
  };
}

/** Drop pending repaints when a terminal ends or the client disconnects. */
export function forgetTerminalRedraws(state: ClientState, key?: string): void {
  if (key === undefined) terminalRedraws.cancelAll(state);
  else terminalRedraws.cancel(state, key);
}

async function handleTerminalSubscribe(p: unknown, ctx: DomainRouteContext): Promise<unknown> {
  const { isActiveClient, state } = ctx;
  const sub = p as TerminalSubscribeParams;
  const registration = sub.slotId || terminalKey(sub);
  // Capture and bump the subscribe sequence BEFORE any await: rapid role tab switches fire two
  // SUBSCRIBE calls back-to-back, and without this gate the older completer clobbers the newer.
  const mySeq = (state.terminalSubscribeSeq.get(registration) ?? 0) + 1;
  state.terminalSubscribeSeq.set(registration, mySeq);
  const key = await resolveTerminalKey(sub);
  const isLatest = () => state.terminalSubscribeSeq.get(registration) === mySeq;
  if (!isLatest()) {
    return { subscribed: false };
  }
  const output = viewerOutput(ctx, key, isLatest);
  const keysToRemove = sub.interactive ? terminalKeysForSlot(state, registration) : [key];
  for (const oldKey of keysToRemove) {
    removeTerminalSubscriptionForKey(state, registration, oldKey);
    terminalRedraws.cancel(state, oldKey);
  }
  const {
    key: subscribedKey,
    handler,
    ptyHandler,
    identity,
    joined,
  } = await terminalSubscribe(sub, output.emit);
  output.attached(ptyHandler);
  if (!isLatest() || !isActiveClient(state)) {
    if (ptyHandler) unsubscribePty(subscribedKey, ptyHandler);
    unsubscribeTerminalPoll(subscribedKey, handler);
    return { subscribed: false };
  }
  state.terminalHandlers.set(subscribedKey, handler);
  if (ptyHandler) {
    state.ptyHandlers.set(subscribedKey, ptyHandler);
  }
  state.terminalIdentities.set(subscribedKey, identity);
  if (joined) terminalRedraws.expect(state, subscribedKey);
  return { subscribed: true };
}

async function handleTerminalUnsubscribe(p: unknown, ctx: DomainRouteContext): Promise<unknown> {
  const { state } = ctx;
  const unsub = p as TerminalSubscribeParams;
  const rawKey = terminalKey(unsub);
  let key = rawKey;
  try {
    key = await resolveTerminalKey(unsub);
  } catch (err) {
    // If the run/session is already gone, fall back to raw legacy key so this client detaches.
    console.warn(
      `[terminal] unsubscribe key resolution failed for ${unsub.slotId}: ${(err as Error).message}`,
    );
  }
  for (const keyToRemove of terminalUnsubscribeKeysForRequest(state, unsub.slotId, key, rawKey)) {
    removeTerminalSubscriptionForKey(state, unsub.slotId, keyToRemove);
    terminalRedraws.cancel(state, keyToRemove);
  }
  return { unsubscribed: true };
}

async function handleTerminalWorkerSubscribe(
  p: unknown,
  ctx: DomainRouteContext,
): Promise<unknown> {
  const { isActiveClient, state } = ctx;
  const sub = p as TerminalWorkerSubscribeParams;
  const key = terminalWorkerUnsubscribeKey(sub);
  const registration = `worker:${key}`;
  const mySeq = (state.terminalSubscribeSeq.get(registration) ?? 0) + 1;
  state.terminalSubscribeSeq.set(registration, mySeq);
  terminalRedraws.cancel(state, key);
  const isLatest = () => state.terminalSubscribeSeq.get(registration) === mySeq;
  const output = viewerOutput(ctx, key, isLatest);
  const {
    key: ptyKey,
    ptyHandler,
    joined,
    inputDelivery,
  } = await terminalWorkerSubscribe(sub, output.emit);
  output.attached(ptyHandler);
  if (!hasPty(ptyKey, ptyHandler)) throw new Error('Worker terminal closed during attachment');
  const subscribed = adoptWorkerTerminalSubscription(
    state,
    key,
    mySeq,
    ptyHandler,
    isActiveClient(state),
  );
  if (!subscribed) return { subscribed: false };
  state.terminalIdentities.set(ptyKey, { worker: sub.worker, workerSubscriptionSeq: mySeq });
  if (joined) terminalRedraws.expect(state, ptyKey);
  return { subscribed: true, workerSubscriptionSeq: mySeq, inputDelivery };
}

async function handleWorkerSessionHistorySubscribe(
  p: unknown,
  ctx: DomainRouteContext,
): Promise<unknown> {
  const { authRuntime, emit, isActiveClient, method, state } = ctx;
  const sub = p as WorkerSessionHistorySubscribeParams;
  const key = workerSessionHistorySubscriptionKey(sub);
  const mySeq = (state.workerSessionHistorySubscribeSeq.get(key) ?? 0) + 1;
  state.workerSessionHistorySubscribeSeq.set(key, mySeq);
  state.workerSessionHistoryHandlers.get(key)?.();
  state.workerSessionHistoryHandlers.delete(key);
  const original = authorizeGatewayMethod(authRuntime, state, method);
  let close: (() => void) | undefined;
  let denied = false;
  const current = () => {
    const reader = authorizeGatewayMethod(authRuntime, state, method);
    if (reader.id !== original.id || (reader.generation ?? 0) !== (original.generation ?? 0))
      throw new GatewayMethodError('AUTH_FORBIDDEN', 'Legacy history reader changed');
  };
  const { result, unsubscribe } = await workerSessionHistorySubscribe(sub, (event, payload) => {
    try {
      current();
    } catch {
      denied = true;
      close?.();
      return;
    }
    if (isActiveClient(state)) emit(event, payload);
  });
  close = unsubscribe;
  try {
    current();
  } catch (error) {
    unsubscribe();
    throw error;
  }
  if (denied) {
    unsubscribe();
    throw new GatewayMethodError('AUTH_FORBIDDEN', 'Legacy history reader changed');
  }
  if (state.workerSessionHistorySubscribeSeq.get(key) === mySeq && isActiveClient(state)) {
    state.workerSessionHistoryHandlers.set(key, unsubscribe);
  } else {
    unsubscribe();
    return { ...result, subscribed: false };
  }
  return result;
}

export const terminalRoutes: DomainRouteTable = {
  // Terminal (TERMINAL_INPUT is reserved before async native checks in route-method.ts)
  [Methods.TERMINAL_SUBSCRIBE]: handleTerminalSubscribe,
  [Methods.TERMINAL_UNSUBSCRIBE]: handleTerminalUnsubscribe,
  [Methods.TERMINAL_SEND]: async (p, { emit }) => {
    const delivery = await terminalSend(p as TerminalSendParams, emit);
    return { sent: true, ...delivery };
  },
  [Methods.TERMINAL_RESIZE]: async (p, { state }) => {
    terminalRedraws.afterResize(state, await terminalResize(p as TerminalResizeParams));
    return { resized: true };
  },
  [Methods.TERMINAL_SCROLL]: (p) => terminalScroll(p as TerminalScrollParams),
  [Methods.TERMINAL_REINIT]: (p) => terminalReinit(p as TerminalReinitParams),
  [Methods.TERMINAL_SNAPSHOT]: (p) => terminalSnapshot(p as TerminalSnapshotParams),
  [Methods.TERMINAL_ATTACHMENT_UPLOAD]: (p, { authRuntime, state }) => {
    // Explicit re-assertion at the write boundary: staging operator-supplied bytes onto a
    // slot must never depend on an upstream gate staying in place.
    requireAuthenticatedSession(authRuntime, state);
    return terminalAttachmentUpload(p as TerminalAttachmentUploadParams);
  },
  [Methods.TERMINAL_ATTACHMENT_DELIVER]: (p, { authRuntime, state }) => {
    requireAuthenticatedSession(authRuntime, state);
    return terminalAttachmentDeliver(p as TerminalAttachmentDeliverParams);
  },
  [Methods.TERMINAL_ATTACHMENT_CLEANUP]: (p, { authRuntime, state }) => {
    requireAuthenticatedSession(authRuntime, state);
    return terminalAttachmentCleanup(p as TerminalAttachmentCleanupParams);
  },
  [Methods.TERMINAL_WORKER_SUBSCRIBE]: handleTerminalWorkerSubscribe,
  [Methods.TERMINAL_WORKER_UNSUBSCRIBE]: (p, { state }) => {
    const key = terminalWorkerUnsubscribeKey(p as TerminalWorkerUnsubscribeParams);
    const registration = `worker:${key}`;
    state.terminalSubscribeSeq.set(
      registration,
      (state.terminalSubscribeSeq.get(registration) ?? 0) + 1,
    );
    const handler = state.workerTerminalHandlers.get(key);
    if (handler) {
      unsubscribeWorkerTerminalPty(key, handler);
      state.workerTerminalHandlers.delete(key);
      state.terminalIdentities.delete(key);
    }
    terminalRedraws.cancel(state, key);
    return { unsubscribed: true };
  },
  [Methods.TERMINAL_WORKER_INPUT]: async (p) => {
    await terminalWorkerInput(p as TerminalWorkerInputParams);
    return { sent: true };
  },
  [Methods.TERMINAL_WORKER_RESIZE]: async (p, { state }) => {
    terminalRedraws.afterResize(state, await terminalWorkerResize(p as TerminalWorkerResizeParams));
    return { resized: true };
  },
  [Methods.TERMINAL_WORKER_SCROLL]: (p) => terminalWorkerScroll(p as TerminalWorkerScrollParams),
  [Methods.TERMINAL_WORKER_SNAPSHOT]: (p) =>
    terminalWorkerSnapshot(p as TerminalWorkerSnapshotParams),
  [Methods.WORKER_SESSION_HISTORY_GET]: (p) =>
    workerSessionHistoryGet(p as WorkerSessionHistoryGetParams),
  [Methods.WORKER_SESSION_HISTORY_SUBSCRIBE]: handleWorkerSessionHistorySubscribe,
  [Methods.WORKER_SESSION_HISTORY_UNSUBSCRIBE]: (p, { state }) => {
    const key = workerSessionHistorySubscriptionKey(p as WorkerSessionHistoryUnsubscribeParams);
    state.workerSessionHistorySubscribeSeq.set(
      key,
      (state.workerSessionHistorySubscribeSeq.get(key) ?? 0) + 1,
    );
    state.workerSessionHistoryHandlers.get(key)?.();
    state.workerSessionHistoryHandlers.delete(key);
    return { unsubscribed: true };
  },
};
