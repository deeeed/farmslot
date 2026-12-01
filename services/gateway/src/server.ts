// server.ts — WebSocket server setup, connection handling, frame routing
import type { IncomingMessage, Server as HttpServer } from 'node:http';

import { WebSocket, WebSocketServer } from 'ws';

import {
  NativeSourceChanged,
  type NativeSourceReceipt,
  NativeSourceUnavailable,
} from '@farmslot/agent-runtime/native/observation';
import { decodeNodeFrame } from '@farmslot/capabilities/screen-frame';
import {
  type AuthenticationRef,
  chatActionRejectCode,
  type EventFrame,
  Events,
  type FleetStatus,
  type GatewayAuthConnectParams,
  Methods,
  NODE_FRAME_MAGIC,
  type PairingExchangeParams,
  type RequestFrame,
  type ResponseFrame,
  ReviewQaConfigurationError,
  type Run,
  type RunUpdatedPayload,
} from '@farmslot/protocol';
import {
  entitySyncRead,
  resourceCollectorReadMethods,
  resourceDependenciesForRead,
  resourceQuery,
  type ResourceReadMethod,
  type ResourceReadStamp,
} from '@farmslot/protocol/client-cache';
import { SlotConfigError } from '@farmslot/slot-config';

import {
  assertBranchObservationsAdmitted,
  handleBranchFsChanged,
} from './automation/branch-watcher.js';
import { tryDispatchNext } from './backlog/dispatch-queue.js';
import { autoDispatchBacklogReady, listBacklogItems } from './backlog/store.js';
import { ChatActionRejectError } from './chat/chat-actions.js';
import { GatewayInternalError, GatewayMethodError } from './core/method-error.js';
import { setSlotUpdateHook } from './core/state.js';
import { noteNodeFrame, unregisterByWs } from './fleet/machine-registry.js';
import { getMachineHealth, markMachineOffline, updateMachineMetrics } from './fleet/node-health.js';
import { acceptNodeLinkStream } from './fleet/node-link.js';
import { failRequestsBoundTo, handleNodeExecOutput, handleNodeResponse } from './fleet/node-rpc.js';
import { pairingExchange } from './fleet/pairing.js';
import {
  clearMachineResourceStatus,
  handleNodeResourceChanged,
  startResourcePolling,
} from './fleet/resource-manager.js';
import { stopSlotEntityExpiries } from './fleet/slot-entities.js';
import { loadFleetStatus, onStateChange } from './fleet/state.js';
import { forgetGitHubAccountsClientInterest } from './integrations/github-accounts.js';
import {
  observedFleetStatus,
  refreshStaleFleet,
  setFleetWorkspacePublisher,
  slotsPublishedToViewers,
  stopServedWorkspaceObservations,
} from './methods/fleet.js';
import { forgetGatewayUpdateClientInterest } from './methods/gateway-status.js';
import { resolveObservedNativeWorkspace } from './methods/native-workspace.js';
import { forgetPRDetailClientInterest } from './methods/pr/detail-observations.js';
import { forgetPRListClientInterest } from './methods/pr/list-cache.js';
import { forgetProviderAccountsClientInterest } from './methods/provider-accounts.js';
import { resetClientResourceIndex, streamUnsubscribe } from './methods/stream-feed.js';
import { taskProgress } from './methods/task.js';
import { parseTerminalKey } from './methods/terminal.js';
import { unsubscribeWorkerTerminalPty } from './methods/terminal-worker.js';
import { tmuxWorkerObservedList } from './methods/tmux-workers.js';
import { workerSessionHistorySubscriptionKey } from './methods/worker-session-history.js';
import { metroUnsubscribeAll } from './methods/workspace.js';
import {
  measureGatewayRequest,
  recordGatewayResponse,
  startPerformanceSampling,
} from './observability/performance.js';
import { initThumbnailCache, unsubscribeThumbnails } from './observability/thumbnail-cache.js';
import { canReadResourceKey, canReadVisibleModelPreferenceKey } from './resources/authorization.js';
import { legacySessionAppends } from './resources/legacy-session-appends.js';
import { nativeCatalogChanges } from './resources/native-catalog-changes.js';
import { nativeConversations } from './resources/native-conversations.js';
import {
  NATIVE_OBSERVED_READS,
  nativeObservations,
  nativeReadInterests,
} from './resources/native-observations.js';
import {
  acceptNodeFileObservation,
  revokeNodeFileObservations,
} from './resources/node-file-observations.js';
import { readWithResourceState, resourceRevisions } from './resources/revisions.js';
import { upstreamObservers } from './resources/upstream-observers.js';
import { acceptWorkerObservation } from './resources/worker-observations.js';
import {
  canReadWorkspaceResourceKey,
  registerWorkspaceReadAlias,
} from './resources/workspace-authorization.js';
import { acceptWorkspaceSourceEvent } from './resources/workspace-node-observations.js';
import { workspaceObservations } from './resources/workspace-observations.js';
import {
  captureWorkspaceRead,
  nativeWorkspaceReadMethods,
  runWorkspaceObservedRead,
  workspaceReadMethods,
} from './resources/workspace-read.js';
import { handleReviewFsChanged } from './review/orchestrator.js';
import { invalidateReviewProgressForMachine } from './review/progress.js';
import { nativeSessionManager } from './runners/native/manager.js';
import { resolveNativeExecutionNode } from './runners/native/node.js';
import { onPtyExit, unsubscribeAllPty } from './runtime/pty-stream.js';
import {
  cleanupAgentScreenSessions,
  ingestNodeFrame,
  startScreenReaper,
  startScreenRelaunchWatcher,
} from './runtime/screen-session.js';
import { INPUT_SEQUENCE_INSTANCE } from './runtime/terminal-input-sequence.js';
import { clearTerminalScrolledScope } from './runtime/terminal-scroll.js';
import { unsubscribeAll } from './runtime/tmux-stream.js';
// Method handlers
import {
  authenticateGatewayClient,
  GatewayAuthError,
  type GatewayAuthRuntime,
  requestProtectsPassword,
  requireAuthenticatedSession,
  resolveRequestIp,
  sanitizeAuthFailureReason,
} from './security/auth.js';
import {
  authorizeGatewayMethod,
  canReceiveBroadcast,
  gatewayWorkspaceAccess,
  isNodeSubjectSession,
} from './security/authorization.js';
import { type CredentialStoreChange, gatewaySignInMethods } from './security/credential-store.js';
import { nativeOwnerCanUseWorkers } from './security/native-owner.js';
import { isGatewayOriginAllowed } from './security/origin.js';
import { personSessionMethods, routePersonSessionMethod } from './security/person-sessions.js';
import { principalOwnerGeneration } from './security/work-originator.js';
import type { ClientState } from './server/client-state.js';
import { eventFrameText } from './server/event-frame.js';
import { forgetTerminalRedraws, routeMethod } from './server/route-method.js';
import { currentSourceResourceChanges, noteRunEvent } from './sources/change-signal.js';
import { handleAgentFsChanged, invalidateTaskProgressForMachine } from './tasks/watcher.js';

let eventSeq = 0;
let backlogAutoDispatchTimer: NodeJS.Timeout | null = null;
let backlogAutoDispatchInterval: NodeJS.Timeout | null = null;
let serverGlobalsInitialized = false;
const ENABLE_RESOURCE_POLL_ALL =
  process.env.FARMSLOT_RESOURCE_POLL_ALL === '1' ||
  process.env.FARMSLOT_RESOURCE_POLL_ALL === 'true';

let clientSeq = 0;
const clients = new Map<WebSocket, ClientState>();
let activeAuthRuntime: GatewayAuthRuntime | null = null;
const invalidationInstalled = new WeakSet<GatewayAuthRuntime>();

/**
 * Inbound WebSocket frame limit (matches `ws` library default of 100 MiB).
 * Oversized frames are rejected with close code 1009. Without a socket-level
 * `error` listener, `ws` emits an unhandled `error` event and Node exits —
 * that is what took the farmdev gateway down on large reconnect/re-present
 * traffic. Keep the cap intentional and always attach the handler below.
 */
export const DEFAULT_WS_MAX_PAYLOAD_BYTES = 100 * 1024 * 1024;

export type CreateWebSocketServerOptions = {
  /** Override inbound max payload (bytes). Tests use a tiny value. */
  maxPayload?: number;
};

function isActiveClient(state: ClientState): boolean {
  return clients.get(state.ws) === state && state.ws.readyState === WebSocket.OPEN;
}

function scheduleBacklogAutoDispatchTick(): void {
  if (listBacklogItems({ status: 'ready' }).items.length === 0) return;
  if (backlogAutoDispatchTimer) return;
  backlogAutoDispatchTimer = setTimeout(() => {
    backlogAutoDispatchTimer = null;
    autoDispatchBacklogReady().catch((err) => {
      console.error(`[backlog] auto-dispatch tick error: ${(err as Error).message}`);
    });
  }, 1_000);
  backlogAutoDispatchTimer.unref();
}

function nextEventSeq(): number {
  return ++eventSeq;
}

export function createWebSocketServer(
  httpServer: HttpServer,
  authRuntime: GatewayAuthRuntime,
  options?: CreateWebSocketServerOptions,
): WebSocketServer {
  const stopPerformance = startPerformanceSampling();
  httpServer.once('close', stopPerformance);
  activeAuthRuntime = authRuntime;
  installCredentialSessionInvalidation(authRuntime);
  const maxPayload = options?.maxPayload ?? DEFAULT_WS_MAX_PAYLOAD_BYTES;
  const wss = new WebSocketServer({
    server: httpServer,
    maxPayload,
    verifyClient: (info, done) => {
      done(isGatewayOriginAllowed(info.origin, info.req.headers.host));
    },
  });

  // Server-level errors must not become unhandled `error` events (Node throws and exits).
  wss.on('error', (err) => {
    console.error(`[server] websocket server error: ${(err as Error).message}`);
  });

  wss.on('connection', (ws: WebSocket, _req: IncomingMessage) => {
    const clientId = `c${++clientSeq}`;
    let initializedState: ClientState | undefined;

    // Attach this before credential refresh so even a connection-initialization failure
    // cannot turn a subsequent socket error into an unhandled process error.
    ws.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      console.error(
        `[server] websocket error on ${clientId}` +
          (initializedState?.clientKind ? ` (${initializedState.clientKind})` : '') +
          `: ${(err as Error).message}` +
          (code ? ` [${code}]` : ''),
      );
    });

    let soloMode: boolean;
    try {
      soloMode = authRuntime.resolver.isSoloMode();
    } catch (err) {
      console.error(
        `[server] websocket connection initialization failed on ${clientId}: ${(err as Error).message}`,
      );
      ws.close(1011, 'internal gateway error');
      return;
    }

    const state: ClientState = {
      id: clientId,
      ws,
      terminalHandlers: new Map(),
      workerTerminalHandlers: new Map(),
      ptyHandlers: new Map(),
      terminalIdentities: new Map(),
      workerSessionHistoryHandlers: new Map(),
      workerSessionHistorySubscribeSeq: new Map(),
      terminalSubscribeSeq: new Map(),
      screenHandlers: new Map(),
      thumbnailSubscribed: false,
      authenticated: soloMode,
      clientKind: soloMode ? 'ui' : undefined,
      authMode: soloMode ? 'none' : undefined,
      authenticatedAt: soloMode ? Date.now() : undefined,
    };
    initializedState = state;
    clients.set(ws, state);
    nativeObservations.attachClient(ws, () =>
      authorizeGatewayMethod(authRuntime, state, Methods.NATIVE_SESSION_READ),
    );

    // Send privileged hello snapshot only after auth when auth is enabled.
    if (soloMode && canReceiveBroadcast(authRuntime, state, Events.HELLO)) {
      sendHello(ws);
    }

    ws.on('message', (raw: Buffer, isBinary: boolean) => {
      // A node's frames are its signs of life when admission probes its socket.
      if (state.clientKind === 'node') noteNodeFrame(ws);
      try {
        // Handle binary frames from nodes (screen capture relay)
        if (isBinary && raw.length > 7 && raw[0] === NODE_FRAME_MAGIC) {
          if (!isNodeSubjectSession(authRuntime, state)) {
            console.warn(`[auth] rejected pre-auth node binary frame from ${state.id}`);
            ws.close(1008, 'node authentication required');
            return;
          }
          handleNodeBinaryFrame(raw);
          return;
        }

        // Route node responses (type: 'res' from gateway-initiated requests)
        let peek;
        try {
          peek = JSON.parse(raw.toString());
        } catch (err) {
          if (!(err instanceof SyntaxError)) throw err;
          // Parse failures are not structured node frames; preserve legacy text handling.
          if (process.env.DEBUG_GATEWAY_FRAMES) {
            console.warn('[server] non-JSON websocket frame routed as text');
          }
          void handleMessage(state, raw, authRuntime, _req).catch((err) => {
            console.error(
              `[server] websocket request failed on ${state.id}: ${(err as Error).message}`,
            );
            ws.close(1011, 'internal gateway error');
          });
          return;
        }
        if (peek.type === 'res' && typeof peek.id === 'string') {
          if (!isNodeSubjectSession(authRuntime, state)) {
            console.warn(`[auth] rejected pre-auth node response from ${state.id}`);
            ws.close(1008, 'node authentication required');
            return;
          }
          handleNodeResponse(
            peek.id,
            peek.ok,
            peek.payload,
            peek.error?.message,
            peek.error?.code,
            ws,
            peek.error?.details,
          );
          return;
        }
        // Route node fs.changed events to task watcher or branch watcher
        if (peek.type === 'event' && peek.event === 'node.fs.changed') {
          if (!isNodeSubjectSession(authRuntime, state)) {
            console.warn(`[auth] rejected pre-auth node event from ${state.id}`);
            ws.close(1008, 'node authentication required');
            return;
          }
          if (legacySessionAppends.accept(ws, peek.payload)) return;
          if (acceptWorkspaceSourceEvent(ws, peek.payload)) return;
          const accepted = acceptNodeFileObservation(ws, peek.payload);
          if (!accepted) return;
          if (handleBranchFsChanged(accepted)) {
            return;
          }
          if (!handleReviewFsChanged(accepted)) {
            handleAgentFsChanged(accepted);
          }
          return;
        }
        // Route node exec output events to per-request streaming callbacks
        if (peek.type === 'event' && peek.event === 'node.exec.output') {
          if (!isNodeSubjectSession(authRuntime, state)) {
            console.warn(`[auth] rejected pre-auth node event from ${state.id}`);
            ws.close(1008, 'node authentication required');
            return;
          }
          handleNodeExecOutput(peek.payload.requestId, peek.payload.stream, peek.payload.data, ws);
          return;
        }
        if (peek.type === 'event' && peek.event === 'node.link.stream') {
          if (!isNodeSubjectSession(authRuntime, state)) {
            ws.close(1008, 'node authentication required');
            return;
          }
          void acceptNodeLinkStream(ws, peek.payload);
          return;
        }
        if (peek.type === 'event' && peek.event === 'node.native.conversation') {
          if (!isNodeSubjectSession(authRuntime, state)) {
            ws.close(1008, 'node authentication required');
            return;
          }
          nativeConversations.accept(ws, peek.payload);
          return;
        }
        if (peek.type === 'event' && peek.event === 'node.native.observation') {
          if (!isNodeSubjectSession(authRuntime, state)) {
            ws.close(1008, 'node authentication required');
            return;
          }
          const receipt = peek.payload as NativeSourceReceipt;
          const registered = resolveNativeExecutionNode(receipt.ownerId, receipt.nodeId);
          if (registered.ws !== ws) {
            ws.close(1008, 'native source socket is not current');
            return;
          }
          nativeObservations.acceptRemote(ws, receipt, () => {
            const current = resolveNativeExecutionNode(receipt.ownerId, receipt.nodeId);
            return current === registered && current.ws === ws && current.nativeAuthority.valid();
          });
          return;
        }
        // Route node resource.changed events to resource manager
        if (peek.type === 'event' && peek.event === 'node.resource.changed') {
          if (!isNodeSubjectSession(authRuntime, state)) {
            console.warn(`[auth] rejected pre-auth node event from ${state.id}`);
            ws.close(1008, 'node authentication required');
            return;
          }
          handleNodeResourceChanged(peek.payload);
          return;
        }

        // Route node-pushed tmux worker inventory/status updates. The node owns
        // sampling so the gateway can broadcast changes without polling every pane.
        if (peek.type === 'event' && peek.event === 'node.tmux.workers.changed') {
          if (!isNodeSubjectSession(authRuntime, state)) {
            console.warn(`[auth] rejected pre-auth node event from ${state.id}`);
            ws.close(1008, 'node authentication required');
            return;
          }
          acceptWorkerObservation(ws, peek.payload);
          return;
        }
        // Route node metrics events to node health
        if (peek.type === 'event' && peek.event === 'node.metrics') {
          if (!isNodeSubjectSession(authRuntime, state)) {
            console.warn(`[auth] rejected pre-auth node event from ${state.id}`);
            ws.close(1008, 'node authentication required');
            return;
          }
          const { machine, metrics } = peek.payload;
          updateMachineMetrics(machine, metrics);
          broadcast({
            type: 'event',
            event: Events.NODE_HEALTH_UPDATED,
            payload: { machine, health: getMachineHealth(machine) },
            seq: ++eventSeq,
          });
          return;
        }
      } catch (err) {
        console.error(
          `[server] node websocket frame failed on ${state.id}: ${(err as Error).message}`,
        );
        ws.close(1011, 'internal gateway error');
        return;
      }
      void handleMessage(state, raw, authRuntime, _req).catch((err) => {
        console.error(
          `[server] websocket request failed on ${state.id}: ${(err as Error).message}`,
        );
        ws.close(1011, 'internal gateway error');
      });
    });

    ws.on('close', () => {
      nativeConversations.disconnect(state);
      nativeConversations.disconnectNode(ws);
      legacySessionAppends.disconnect(ws);
      nativeObservations.detachClient(ws);
      nativeObservations.disconnectRemote(ws);
      failRequestsBoundTo(ws);
      // Cleanup node registration
      revokeNodeFileObservations(ws);
      const disconnectedMachine = unregisterByWs(ws);
      nativeConversations.reconcile();
      if (disconnectedMachine) {
        invalidateTaskProgressForMachine(disconnectedMachine);
        invalidateReviewProgressForMachine(disconnectedMachine);
        markMachineOffline(disconnectedMachine);
        cleanupAgentScreenSessions(disconnectedMachine);
        clearMachineResourceStatus(disconnectedMachine).catch((err) => {
          console.warn(
            `[server] clearMachineResourceStatus failed for ${disconnectedMachine}: ${(err as Error).message}`,
          );
        });
        console.log(`Node disconnected: ${disconnectedMachine}`);
        broadcast({
          type: 'event',
          event: Events.NODE_DISCONNECTED,
          payload: { machine: disconnectedMachine },
          seq: ++eventSeq,
        });
        // Broadcast fleet update so UI reflects offline status immediately
        loadFleetStatus(true, false, { newest: true })
          .then((fleet) => {
            broadcast({
              type: 'event',
              event: Events.FLEET_UPDATED,
              payload: { fleet },
              seq: ++eventSeq,
            });
          })
          .catch((err) => {
            console.warn(
              `[server] fleet refresh on node disconnect failed: ${(err as Error).message}`,
            );
          });
      }

      upstreamObservers.disconnect(state);
      forgetPRListClientInterest(state.id);
      forgetPRDetailClientInterest(state.id);
      forgetGatewayUpdateClientInterest(state.id);
      forgetGitHubAccountsClientInterest(state.id);
      forgetProviderAccountsClientInterest(state.id);

      // Cleanup terminal subscriptions for this client and invalidate any
      // terminal.subscribe RPC that is still awaiting target resolution.
      // Keep this in sync with the pre-await sequence bump in TERMINAL_SUBSCRIBE.
      for (const slotId of new Set([
        ...state.terminalSubscribeSeq.keys(),
        ...[...state.terminalHandlers.keys(), ...state.ptyHandlers.keys()].map(
          (key) => parseTerminalKey(key).slotId,
        ),
      ])) {
        state.terminalSubscribeSeq.set(slotId, (state.terminalSubscribeSeq.get(slotId) ?? 0) + 1);
      }
      for (const handler of state.terminalHandlers.values()) {
        unsubscribeAll(handler);
      }
      for (const handler of state.ptyHandlers.values()) {
        unsubscribeAllPty(handler);
      }
      for (const [key, handler] of state.workerTerminalHandlers) {
        unsubscribeWorkerTerminalPty(key, handler);
      }
      forgetTerminalRedraws(state);
      for (const key of new Set([
        ...state.workerSessionHistorySubscribeSeq.keys(),
        ...state.workerSessionHistoryHandlers.keys(),
      ])) {
        state.workerSessionHistorySubscribeSeq.set(
          key,
          (state.workerSessionHistorySubscribeSeq.get(key) ?? 0) + 1,
        );
      }
      for (const unsubscribe of state.workerSessionHistoryHandlers.values()) {
        unsubscribe();
      }
      state.workerSessionHistoryHandlers.clear();
      // Cleanup metro watchers for this client
      metroUnsubscribeAll(state.id);
      // Cleanup screen subscriptions for this client
      for (const [key, handler] of state.screenHandlers) {
        const resourceId = key.slice(key.indexOf(':') + 1);
        streamUnsubscribe(state.ws, key, handler, resourceId === 'auto' ? undefined : resourceId);
      }
      resetClientResourceIndex(ws);
      if (state.thumbnailSubscribed) {
        state.thumbnailSubscribed = false;
        unsubscribeThumbnails();
      }
      clients.delete(ws);
    });
  });

  return wss;
}

/**
 * Register the process-global side effects the gateway needs exactly once:
 * event bridges (PTY exit, fleet state change), the backlog auto-dispatch
 * interval, and the demand-driven pollers/reapers. These are NOT per-connection
 * and MUST NOT live in createWebSocketServer — that runs once per listening
 * server (plaintext ws + TLS wss), and a second registration would duplicate
 * TERMINAL_EXITED/FLEET_UPDATED broadcasts, double-run auto-dispatch, and leak a
 * resource-poll interval. Idempotent so a stray second call is a no-op.
 */
export function initServerGlobals(): void {
  if (serverGlobalsInitialized) return;
  serverGlobalsInitialized = true;
  setFleetWorkspacePublisher((fleet) => broadcastEvent(Events.FLEET_UPDATED, { fleet }));

  // Broadcast PTY exit events to all clients
  onPtyExit((slotId, exitCode) => {
    const terminal = parseTerminalKey(slotId);
    if (slotId.startsWith('workspace:')) {
      clearTerminalScrolledScope(slotId);
    } else if (terminal.slotId) {
      clearTerminalScrolledScope(`slot:${terminal.slotId}`);
    }
    clearTerminalScrolledScope(`worker:${slotId}`);
    let sent = false;
    for (const [ws, state] of clients) {
      const identity = state.terminalIdentities.get(slotId);
      if (!identity) continue;
      if ('worker' in identity) {
        state.workerTerminalHandlers.delete(slotId);
        state.terminalIdentities.delete(slotId);
        forgetTerminalRedraws(state, slotId);
      }
      sendEvent(ws, Events.TERMINAL_EXITED, { ...identity, exitCode });
      sent = true;
    }
    if (!sent) {
      broadcast({
        type: 'event',
        event: Events.TERMINAL_EXITED,
        payload: { ...terminal, exitCode },
        seq: ++eventSeq,
      });
    }
  });

  // Full-fleet resource polling can execute project health hooks for every slot.
  // Keep it opt-in; request paths like resource.health still probe on demand.
  if (ENABLE_RESOURCE_POLL_ALL) {
    startResourcePolling(broadcastEvent);
  } else {
    console.log(
      '[resource-manager] full-fleet polling disabled (set FARMSLOT_RESOURCE_POLL_ALL=1)',
    );
  }

  // Start screen handler reaper (30s interval) — cleans dead WS handlers from HMR
  startScreenReaper();

  // Rebind active browser capture sessions when a relaunch swaps the pid, so
  // node-side capture no longer pins the dead Chromium until the viewer
  // reconnects.
  startScreenRelaunchWatcher();

  // A deploy can leave the gateway-local native host on the previous runtime: refresh it, and
  // start the current one when that stopped it, before observing it. A busy host keeps running
  // and refreshes at a later launch. Tests never touch the operator's host: every test runner
  // context counts, as for the backlog store (node --test sets 'child-v8').
  const nativeRefresh = process.env.NODE_TEST_CONTEXT
    ? Promise.resolve()
    : nativeSessionManager
        .refreshStaleHost()
        .then(async ({ refreshed, busy }) => {
          if (refreshed) {
            await nativeSessionManager.warm();
            console.log('[native] refreshed the local host onto the current runtime');
          } else if (busy.length)
            console.warn(`[native] local host refresh waits for: ${busy.join('; ')}`);
        })
        // Startup goes on without it: launches retry the refresh, and observation reports
        // an unavailable host rather than blocking the gateway.
        .catch((error: unknown) => console.error('[native] local host refresh failed:', error));
  const nativeOwner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID;
  if (nativeOwner)
    void nativeRefresh.then(() =>
      nativeObservations.startLocal(nativeOwner).catch((error) => {
        if (!(error instanceof NativeSourceUnavailable)) throw error;
        // Source failure is published and marked reads expose error/Retry; no host launches.
      }),
    );
  // Init thumbnail cache (demand-driven — only polls when clients subscribe)
  initThumbnailCache(broadcastEvent);
  resourceRevisions.setPublisher((payload) => {
    if (
      payload.changes.some(
        ({ key }) => key.family === 'capabilities' && Object.keys(key).length === 1,
      )
    )
      nativeCatalogChanges.catalogChanged();
    // A viewer on entity sync applies pushed slots without the read that inspected workspaces.
    if (payload.changes.some(({ key }) => key.family === 'slot') && hasConnectedViewers())
      slotsPublishedToViewers();
    broadcastEvent(Events.RESOURCE_CHANGED, payload);
  });

  // Watch for fleet state changes and broadcast
  const publishFleetChange = (fleet: FleetStatus) => {
    broadcast({
      type: 'event',
      event: Events.FLEET_UPDATED,
      payload: { fleet },
      seq: ++eventSeq,
    });
    // Auto-dispatch queued items when slots free up
    tryDispatchNext().catch((err) => {
      console.error(`[dispatch-queue] auto-dispatch error: ${(err as Error).message}`);
    });
    scheduleBacklogAutoDispatchTick();
  };
  onStateChange(publishFleetChange);
  backlogAutoDispatchInterval = setInterval(scheduleBacklogAutoDispatchTick, 60_000);
  backlogAutoDispatchInterval.unref();

  // Hook: broadcast fleet update whenever updateSlotStatus writes to disk.
  // This ensures the UI sees changes immediately instead of waiting for chokidar.
  setSlotUpdateHook(() => {
    loadFleetStatus(true, false, { newest: true })
      .then(publishFleetChange)
      .catch((err) => {
        console.warn(`[server] slot update hook fleet refresh failed: ${(err as Error).message}`);
      });
  });
}

export function disposeServerResourceObservations(): void {
  nativeObservations.dispose();
  workspaceObservations.dispose();
  stopServedWorkspaceObservations();
  stopSlotEntityExpiries();
}

/** Test-only: reset the once-guard so a suite can re-exercise initServerGlobals. */
export function resetServerGlobalsForTests(): void {
  if (process.env.NODE_TEST_CONTEXT !== '1') {
    throw new Error('resetServerGlobalsForTests is only available during tests');
  }
  serverGlobalsInitialized = false;
  disposeServerResourceObservations();
  setFleetWorkspacePublisher(undefined);
  if (backlogAutoDispatchInterval) {
    clearInterval(backlogAutoDispatchInterval);
    backlogAutoDispatchInterval = null;
  }
}

function handleNodeBinaryFrame(raw: Buffer): void {
  // Envelope decoded by the shared codec (@farmslot/capabilities) — same source of truth
  // the node uses to encode. Magic already checked by the caller.
  const decoded = decodeNodeFrame(raw);
  if (!decoded) return;
  ingestNodeFrame(decoded.slotId, decoded.payload, decoded.keyFrame, decoded.width, decoded.height);
}

/** The connection is admitted. Clients read the fleet themselves; nothing reads this payload. */
function sendHello(ws: WebSocket): void {
  sendEvent(ws, Events.HELLO, {});
}

async function handleMessage(
  state: ClientState,
  raw: Buffer,
  authRuntime: GatewayAuthRuntime,
  req: IncomingMessage,
): Promise<void> {
  let frame: RequestFrame;
  try {
    frame = JSON.parse(raw.toString());
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    console.warn('[server] ignoring malformed request frame');
    return;
  }

  if (frame.type !== 'req') return;
  return measureGatewayRequest(frame.method, () => dispatchMessage(state, frame, authRuntime, req));
}

async function dispatchMessage(
  state: ClientState,
  frame: RequestFrame,
  authRuntime: GatewayAuthRuntime,
  req: IncomingMessage,
): Promise<void> {
  if (personSessionMethods.has(frame.method)) {
    try {
      const result = await routePersonSessionMethod(
        frame.method,
        frame.params ?? {},
        authRuntime,
        state,
        resolveRequestIp(req, authRuntime.store.env),
        requestProtectsPassword(req, authRuntime.store.env),
      );
      sendResponse(state.ws, frame.id, true, result);
    } catch (error) {
      if (!(error instanceof GatewayMethodError)) {
        console.error('[auth] person-session request failed');
        sendResponse(state.ws, frame.id, false, undefined, {
          code: 'INTERNAL_ERROR',
          message: 'Sign-in request failed.',
        });
      } else
        sendResponse(state.ws, frame.id, false, undefined, {
          code: error.code,
          message: error.message,
        });
    }
    return;
  }

  if (frame.method === Methods.PAIRING_EXCHANGE) {
    try {
      const result = pairingExchange((frame.params ?? {}) as PairingExchangeParams, authRuntime);
      sendResponse(state.ws, frame.id, true, result);
    } catch (err) {
      if (!(err instanceof GatewayMethodError)) {
        console.error(`[server] pairing exchange failed on ${state.id}: ${(err as Error).message}`);
      }
      sendResponse(state.ws, frame.id, false, undefined, {
        code: err instanceof GatewayMethodError ? err.code : 'PAIRING_FAILED',
        message: err instanceof GatewayMethodError ? err.message : 'Pairing exchange failed',
      });
    }
    return;
  }

  if (frame.method === Methods.AUTH_CONNECT) {
    const authParams = (frame.params ?? {}) as GatewayAuthConnectParams;
    const clientKind = authParams.clientKind;
    if (clientKind !== 'ui' && clientKind !== 'companion' && clientKind !== 'node') {
      sendResponse(state.ws, frame.id, false, undefined, {
        code: 'AUTH_INVALID_CLIENT',
        message: 'auth.connect requires clientKind ui, companion, or node',
      });
      return;
    }
    let result: Awaited<ReturnType<typeof authenticateGatewayClient>>;
    try {
      result = await authenticateGatewayClient({
        runtime: authRuntime,
        connectParams: authParams,
        clientIp: resolveRequestIp(req, authRuntime.store.env),
      });
    } catch (err) {
      console.error(`[server] auth.connect failed on ${state.id}: ${(err as Error).message}`);
      sendResponse(state.ws, frame.id, false, undefined, {
        code: 'INTERNAL_ERROR',
        message: 'Internal gateway error',
      });
      return;
    }
    if (!result.ok) {
      const retry = result.retryAfterMs
        ? ` Retry after ${Math.ceil(result.retryAfterMs / 1000)}s.`
        : '';
      sendResponse(state.ws, frame.id, false, undefined, {
        code: result.rateLimited
          ? 'AUTH_RATE_LIMITED'
          : result.reason === 'person_session_required'
            ? 'AUTH_PERSON_SESSION_REQUIRED'
            : result.reason === 'session_ended'
              ? 'AUTH_SESSION_ENDED'
              : 'AUTH_FAILED',
        message:
          result.reason === 'person_session_required'
            ? 'Sign in again using a current Farmslot client.'
            : `Gateway authentication failed: ${sanitizeAuthFailureReason(result.reason)}.${retry}`,
        // Clients choose their sign-in field from this; it names no principal.
        details: { signIn: gatewaySignInMethods(authRuntime.store.snapshot()) },
      });
      return;
    }
    if (clientKind === 'node' && result.principal?.subject.type !== 'node') {
      sendResponse(state.ws, frame.id, false, undefined, {
        code: 'AUTH_FORBIDDEN',
        message: 'auth.connect with clientKind node requires a node-subject principal',
        userAction: 'issue a node credential and reconnect',
      });
      return;
    }
    if (
      state.authentication &&
      (!sameAuthenticationSession(state.authentication, result.authentication) ||
        (state.clientKind !== undefined && state.clientKind !== clientKind))
    ) {
      sendResponse(state.ws, frame.id, false, undefined, {
        code: 'AUTH_RECONNECT_REQUIRED',
        message: 'Changing gateway credentials or client kind requires a fresh connection',
      });
      return;
    }
    state.authenticated = true;
    state.clientKind = clientKind;
    state.authMode = result.mode ?? authRuntime.auth.mode;
    state.authenticatedAt = Date.now();
    state.authentication = result.authentication;
    let gatewayPing = true;
    try {
      authorizeGatewayMethod(authRuntime, state, Methods.GATEWAY_PING);
    } catch (error) {
      if (!(error instanceof GatewayMethodError) || error.code !== 'AUTH_FORBIDDEN') throw error;
      // Capabilities describe this account's existing permission, not a guard exemption.
      gatewayPing = false;
    }
    console.log(`[auth] ${clientKind} authenticated using ${state.authMode}`);
    const collectorMethods = resourceCollectorReadMethods();
    sendResponse(state.ws, frame.id, true, {
      ok: true,
      clientKind,
      authMode: state.authMode,
      authenticatedAt: state.authenticatedAt,
      capabilities: {
        httpBearerAuth: !authRuntime.resolver.isSoloMode(),
        personSessions: true,
        voiceInstructionFormatting: true,
        gatewayPing,
        performanceDiagnostics: 1,
        conversationStreaming: 1,
        resourceChanges: {
          version: 1,
          epoch: resourceRevisions.epoch,
          versionLists: true,
          entitySync: true,
          observedReads: 1,
          workspaceReads: 1,
          ...(collectorMethods.length
            ? { upstreamObservers: { version: 1, methods: collectorMethods } }
            : {}),
        },
        batchedContent: true,
        conditionalFileWrites: true,
        terminalInputSequence: { instance: INPUT_SEQUENCE_INSTANCE, durable: true },
        workspaceAccess: gatewayWorkspaceAccess(
          result.principal,
          authRuntime.store.snapshot().principals,
        ),
      },
      principal: result.principal
        ? {
            id: result.principal.id,
            generation: result.principal.generation ?? 0,
            displayName: result.principal.subject.displayName,
            subjectKind: result.principal.subject.type,
            roles: result.principal.roles,
          }
        : undefined,
    });
    const changes = currentSourceResourceChanges();
    if (changes) await broadcastResourceChanges(changes, state.ws);
    if (canReceiveBroadcast(authRuntime, state, Events.HELLO)) sendHello(state.ws);
    return;
  }

  try {
    requireAuthenticatedSession(authRuntime, state);
  } catch (err) {
    if (!(err instanceof GatewayAuthError)) {
      console.error(
        `[server] authenticated session resolution failed on ${state.id}: ${(err as Error).message}`,
      );
      sendResponse(state.ws, frame.id, false, undefined, {
        code: 'INTERNAL_ERROR',
        message: 'Internal gateway error',
      });
      return;
    }
    const authErr = err;
    sendResponse(state.ws, frame.id, false, undefined, {
      code: authErr.code,
      message: authErr.message,
    });
    return;
  }

  const requestCredential =
    state.authentication?.kind === 'credential' ? state.authentication.credentialId : undefined;
  const requestClientKind = state.clientKind;
  let requestAllowsWorkers = false;
  const nativeResponseRefusal = () => {
    if (!frame.method.startsWith('native.')) return undefined;
    const changed =
      state.authentication?.kind === 'credential'
        ? state.authentication.credentialId !== requestCredential
        : requestCredential !== undefined;
    try {
      if (changed || state.clientKind !== requestClientKind)
        throw new GatewayAuthError('Native request identity changed');
      requireAuthenticatedSession(authRuntime, state);
      const principal = authorizeGatewayMethod(authRuntime, state, frame.method);
      if (requestAllowsWorkers && !nativeOwnerCanUseWorkers(principal))
        throw new GatewayAuthError('Native worker authority changed');
      return undefined;
    } catch {
      // Revoked or unresolvable authority cannot receive even a delayed error's
      // private details. Preserve normal identity-management response semantics.
      return {
        code: 'AUTH_FORBIDDEN',
        message: 'Native request authority changed before delivery',
      };
    }
  };
  const emit = (event: string, payload: unknown) => {
    if (!nativeResponseRefusal()) sendEvent(state.ws, event, payload);
  };

  try {
    // Inventory and delayed errors can include worker details even without a worker selector.
    if (frame.method.startsWith('native.'))
      requestAllowsWorkers = nativeOwnerCanUseWorkers(
        authorizeGatewayMethod(authRuntime, state, frame.method),
      );
    const observed = frame.resourceRead !== undefined;
    if (observed && (!frame.resourceRead || frame.resourceRead.version !== 1))
      throw new GatewayMethodError(
        'RESOURCE_OBSERVATION_UNSUPPORTED',
        'Unsupported observed-read version',
      );
    // One typed adapter validates all marked reads. Domain params do not carry view flags.
    // Visible-model preferences are principal-scoped too; their key needs the reader identity.
    const reader =
      frame.method.startsWith('native.') || frame.method === Methods.RUNNER_VISIBLE_MODELS_GET
        ? authorizeGatewayMethod(authRuntime, state, frame.method)
        : undefined;
    // Real history cursor pages keep after/limit on the route; durable query identity excludes them.
    const nativeInterests =
      observed && reader ? nativeReadInterests(frame.method, frame.params, reader.id) : undefined;
    // Entity sync (ADR-071 Amendment 4): a versions or ids read of fleet.status or pr.list reads
    // the resource its view reads, so it is stamped and admitted as that view.
    const entityRead =
      observed && (frame.method === Methods.FLEET_STATUS || frame.method === Methods.PR_LIST)
        ? entitySyncRead(frame.params)
        : undefined;
    if (entityRead && !entityRead.ok)
      throw new GatewayMethodError('INVALID_PARAMS', entityRead.message);
    const entityShape = entityRead?.ok ? entityRead.shape : undefined;
    if (entityShape && frame.method === Methods.FLEET_STATUS) state.entitySync = true;
    const query =
      observed && !nativeInterests
        ? resourceQuery(
            frame.method as ResourceReadMethod,
            entityShape && entityRead?.ok ? entityRead.view : frame.params,
            reader?.id,
          )
        : undefined;
    // The read shape stays on the dispatched params; the query names only the view.
    const params = entityShape ? frame.params : (query?.params ?? frame.params);
    if (query && reader && frame.method === Methods.RUNNER_VISIBLE_MODELS_GET)
      nativeObservations.observeVisibleModels(state.ws, reader);
    const workspace =
      observed &&
      (workspaceReadMethods.includes(frame.method) ||
        nativeWorkspaceReadMethods.includes(frame.method));
    // runId pins mutable slot identity only on marked reads. Legacy slotless frozen Git semantics remain unchanged.
    const workspaceParams = params as Record<string, unknown> | undefined;
    if (workspace) authorizeGatewayMethod(authRuntime, state, frame.method);
    const dispatchParams =
      workspace && workspaceParams?.slotId && workspaceParams?.runId
        ? Object.fromEntries(Object.entries(workspaceParams).filter(([key]) => key !== 'runId'))
        : params;
    let nativeWorkspaceIdentity:
      | import('./resources/workspace-read.js').NativeWorkspaceIdentity
      | undefined;
    const checkWorkspace = workspace
      ? await captureWorkspaceRead(
          params as Record<string, unknown>,
          [...query!.dependencies],
          nativeWorkspaceReadMethods.includes(frame.method)
            ? async () => {
                nativeWorkspaceIdentity = await resolveObservedNativeWorkspace(
                  authorizeGatewayMethod(authRuntime, state, frame.method),
                  params as Record<string, unknown>,
                );
                return nativeWorkspaceIdentity;
              }
            : undefined,
        )
      : undefined;
    const read = () =>
      observed && frame.method === Methods.FLEET_STATUS && !entityShape
        ? loadFleetStatus(false, true).then((loaded) => {
            refreshStaleFleet(loaded);
            return observedFleetStatus(loaded);
          })
        : observed && frame.method === Methods.TASK_PROGRESS
          ? taskProgress(params as import('@farmslot/protocol').TaskProgressParams, {
              observed: true,
            })
          : observed && frame.method === Methods.TMUX_WORKER_LIST
            ? tmuxWorkerObservedList(params as import('@farmslot/protocol').TmuxWorkerListParams)
            : routeMethod(frame.method, dispatchParams, {
                authRuntime,
                broadcast,
                emit,
                isActiveClient,
                nextEventSeq,
                state,
              });
    const checkSource =
      observed && frame.method === Methods.FLEET_STATUS
        ? await assertBranchObservationsAdmitted()
        : undefined;
    const dependencies =
      nativeInterests?.map(({ key }) => key) ??
      query?.dependencies ??
      (workspaceReadMethods.includes(frame.method) ||
      nativeWorkspaceReadMethods.includes(frame.method)
        ? undefined
        : resourceDependenciesForRead(frame.method, frame.params, reader?.id));
    const needsAdmission = [
      Methods.TMUX_WORKER_LIST,
      Methods.TASK_PROGRESS,
      Methods.FLEET_STATUS,
      ...workspaceReadMethods,
      ...nativeWorkspaceReadMethods,
      ...NATIVE_OBSERVED_READS,
    ].some((method) => method === frame.method);
    const performRead = () => (workspace ? runWorkspaceObservedRead(read) : read());
    const result = nativeInterests
      ? await nativeObservations.read(state.ws, nativeInterests, performRead, () =>
          resourceRevisions.sample(nativeInterests.map(({ key }) => key)),
        )
      : dependencies && (observed || !needsAdmission)
        ? await readWithResourceState(dependencies, performRead)
        : { payload: await performRead(), resourceState: undefined };
    checkSource?.();
    await checkWorkspace?.();
    if (observed) {
      const changedCredential =
        state.authentication?.kind === 'credential'
          ? state.authentication.credentialId !== requestCredential
          : requestCredential !== undefined;
      if (changedCredential || state.clientKind !== requestClientKind)
        throw new GatewayMethodError(
          'AUTH_FORBIDDEN',
          'Observed read identity changed before delivery',
        );
      requireAuthenticatedSession(authRuntime, state);
      authorizeGatewayMethod(authRuntime, state, frame.method);
    }
    if (
      frame.method === Methods.NATIVE_SESSION_SUBSCRIBE &&
      result.payload &&
      typeof result.payload === 'object' &&
      'subscriptionId' in result.payload &&
      typeof result.payload.subscriptionId === 'string'
    ) {
      nativeConversations.assertCurrent(state, result.payload.subscriptionId);
      const initialBytes =
        Buffer.byteLength(
          JSON.stringify({ type: 'res', id: frame.id, ok: true, payload: result.payload }),
        ) + 64;
      if (state.ws.bufferedAmount + initialBytes > 1024 * 1024) {
        nativeConversations.unsubscribe(state, result.payload.subscriptionId);
        state.ws.close(1013, 'Conversation resync required');
        return;
      }
    }
    const refusal = nativeResponseRefusal();
    if (!refusal && nativeWorkspaceIdentity && query)
      for (const key of query.dependencies)
        registerWorkspaceReadAlias(state, key, nativeWorkspaceIdentity);
    sendResponse(
      state.ws,
      frame.id,
      !refusal,
      refusal ? undefined : result.payload,
      refusal,
      result.resourceState,
    );
    if (
      frame.method === Methods.NATIVE_SESSION_SUBSCRIBE &&
      result.payload &&
      typeof result.payload === 'object' &&
      'subscriptionId' in result.payload &&
      typeof result.payload.subscriptionId === 'string'
    ) {
      if (refusal) nativeConversations.unsubscribe(state, result.payload.subscriptionId);
      else nativeConversations.activate(state, result.payload.subscriptionId);
    }
    if (!refusal && frame.method === Methods.WORKER_SESSION_HISTORY_SUBSCRIBE) {
      const key = workerSessionHistorySubscriptionKey(
        frame.params as import('@farmslot/protocol').WorkerSessionHistorySubscribeParams,
      );
      state.workerSessionHistoryHandlers.get(key)?.activate?.();
    }
  } catch (err) {
    const refusal = nativeResponseRefusal();
    if (refusal) {
      sendResponse(state.ws, frame.id, false, undefined, refusal);
      return;
    }
    const rawMessage = err instanceof Error ? err.message : String(err);
    let message = rawMessage;
    let code = 'METHOD_ERROR';
    let userAction: string | undefined;
    let details: unknown;
    if (err instanceof GatewayInternalError) {
      const causeMessage = err.cause instanceof Error ? err.cause.message : String(err.cause);
      code = 'INTERNAL_ERROR';
      message = 'Internal gateway error';
      console.error(`[server] route method ${frame.method} failed on ${state.id}: ${causeMessage}`);
    } else if (rawMessage.startsWith('Unknown method:')) {
      code = 'METHOD_NOT_FOUND';
    } else if (err instanceof NativeSourceUnavailable || err instanceof NativeSourceChanged) {
      code = err.code;
    } else if (err instanceof GatewayAuthError) {
      code = err.code;
    } else if (err instanceof GatewayMethodError || err instanceof SlotConfigError) {
      code = err.code;
      userAction = err.userAction;
      details = err.details;
    } else if (err instanceof ReviewQaConfigurationError) {
      code = err.code;
      details = err.details;
    } else if (err instanceof ChatActionRejectError) {
      // A specific err.code (e.g. 'RequiresExplicitMergeMain') wins over the
      // generic CHAT_ACTION_REJECT_<REASON> derivation so callers can
      // distinguish it from ordinary precondition failures.
      const specific = (err as Error & { code?: string }).code;
      code = specific ?? chatActionRejectCode(err.reason);
    }
    sendResponse(state.ws, frame.id, false, undefined, {
      code,
      message,
      ...(userAction ? { userAction } : {}),
      ...(details !== undefined ? { details } : {}),
    });
  }
}

function sendResponse(
  ws: WebSocket,
  id: string,
  ok: boolean,
  payload?: unknown,
  error?: NonNullable<ResponseFrame['error']>,
  resourceState?: ResourceReadStamp,
): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  const frame: ResponseFrame = { type: 'res', id, ok };
  if (ok) {
    frame.payload = payload;
    if (resourceState) frame.resourceState = resourceState;
  } else frame.error = error;
  const serialized = JSON.stringify(frame);
  recordGatewayResponse(Buffer.byteLength(serialized), ok);
  ws.send(serialized);
}

function sendEvent(ws: WebSocket, event: string, payload: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(eventFrameText(event, wirePayload(event, payload), ++eventSeq));
}

/**
 * The payload as a connection receives it. `run.updated` goes out as a notice: the CLI's run
 * watch and recipe proofs read only its fields, and other clients reread the run. The gateway's
 * own observers keep the whole run, in-process.
 */
function wirePayload(event: string, payload: unknown): unknown {
  if (event !== Events.RUN_UPDATED) return payload;
  const run = (payload as { run?: Run } | undefined)?.run;
  if (!run) return payload;
  const notice: RunUpdatedPayload = {
    run: {
      id: run.id,
      project: run.project,
      status: run.status,
      slotId: run.slotId,
      updatedAt: run.updatedAt,
    },
  };
  return notice;
}

let resourcePublicationTail: Promise<void> = Promise.resolve();
function broadcastResourceChanges(
  payload: import('@farmslot/protocol').ResourceChangedPayload,
  only?: WebSocket,
): Promise<void> {
  const recipients = [...clients].map(([ws, state]) => ({
    ws,
    state,
    authentication: state.authentication,
    clientKind: state.clientKind,
  }));
  const delivery = resourcePublicationTail.then(() =>
    deliverResourceChanges(payload, only, recipients),
  );
  resourcePublicationTail = delivery;
  return delivery;
}

async function deliverResourceChanges(
  payload: import('@farmslot/protocol').ResourceChangedPayload,
  only: WebSocket | undefined,
  recipients: Array<{
    ws: WebSocket;
    state: ClientState;
    authentication: ClientState['authentication'];
    clientKind: ClientState['clientKind'];
  }>,
): Promise<void> {
  if (!activeAuthRuntime) return;
  for (const { ws, state, authentication, clientKind } of recipients) {
    if (
      (only && ws !== only) ||
      ws.readyState !== WebSocket.OPEN ||
      clients.get(ws) !== state ||
      state.authentication !== authentication ||
      state.clientKind !== clientKind
    )
      continue;
    try {
      const allowed = await Promise.all(
        payload.changes.map(({ key }) =>
          key.family === 'native-session' || key.family === 'profiles'
            ? nativeObservations
                .canReadKey(ws, key)
                .then(
                  (native) =>
                    native || canReadVisibleModelPreferenceKey(activeAuthRuntime!, state, key),
                )
            : key.family === 'workspace'
              ? canReadWorkspaceResourceKey(activeAuthRuntime!, state, key)
              : canReadResourceKey(activeAuthRuntime!, state, key),
        ),
      );
      if (
        state.authentication !== authentication ||
        state.clientKind !== clientKind ||
        clients.get(ws) !== state ||
        ws.readyState !== WebSocket.OPEN
      )
        continue;
      const changes = payload.changes.filter((_, index) => allowed[index]);
      if (!changes.length) continue;
      const frame: EventFrame = {
        type: 'event',
        event: Events.RESOURCE_CHANGED,
        payload: { ...payload, changes },
        seq: ++eventSeq,
      };
      ws.send(JSON.stringify(frame), (error) => {
        // A failed notice cannot leave a live socket silently out of sync.
        if (error) ws.terminate();
      });
    } catch (error) {
      console.error(
        `[server] resource authorization failed for ${state.id}: ${(error as Error).message}`,
      );
      ws.close(1011, 'Resource synchronization requires reconnect');
    }
  }
}

/**
 * `fleet.updated` carries the whole fleet, which the CLI and the TUI render, and
 * `pr.list.updated` the whole PR list when it changed. A connection on entity sync holds those
 * rows already and uses the events only as notices: this is the frame it gets. Undefined for
 * every other event.
 */
function withoutHeldList(frame: EventFrame): EventFrame | undefined {
  if (frame.event === Events.FLEET_UPDATED) return { ...frame, payload: {} };
  if (frame.event !== Events.PR_LIST_UPDATED) return undefined;
  const payload: unknown = frame.payload;
  return {
    ...frame,
    payload:
      payload && typeof payload === 'object'
        ? Object.fromEntries(Object.entries(payload).filter(([field]) => field !== 'prs'))
        : payload,
  };
}

export function broadcast(frame: EventFrame, ownerId?: string, ownerGeneration?: number): void {
  if (frame.event === Events.RESOURCE_CHANGED) {
    broadcastResourceChanges(frame.payload as import('@farmslot/protocol').ResourceChangedPayload);
    return;
  }
  noteRunEvent(frame.event, frame.payload);
  const sent: EventFrame = { ...frame, payload: wirePayload(frame.event, frame.payload) };
  // Each variant is serialized once, and only when a connection receives it.
  let whole: string | undefined;
  let notice: string | undefined;
  const withoutList = withoutHeldList(sent);
  let authorizationFaultLogged = false;
  for (const [ws, state] of clients) {
    if (ws.readyState !== WebSocket.OPEN || activeAuthRuntime === null) continue;
    let canReceive: boolean;
    try {
      canReceive = canReceiveBroadcast(activeAuthRuntime, state, frame.event);
      if (canReceive && ownerId !== undefined) {
        const resolved = activeAuthRuntime.resolver.resolveSessionPrincipal(state);
        canReceive =
          resolved.ok &&
          resolved.principal.id === ownerId &&
          (ownerGeneration === undefined ||
            (resolved.principal.generation ?? 0) === ownerGeneration);
      }
    } catch (err) {
      // Live authorization must fail closed for this receiver without turning every
      // timer, monitor, and request that broadcasts into an uncaught crash path.
      if (!authorizationFaultLogged) {
        console.error(
          `[server] broadcast authorization failed for ${frame.event}: ${(err as Error).message}`,
        );
        authorizationFaultLogged = true;
      }
      continue;
    }
    if (!canReceive) continue;
    if (withoutList && state.entitySync) ws.send((notice ??= JSON.stringify(withoutList)));
    else ws.send((whole ??= JSON.stringify(sent)));
  }
}

/**
 * True while an authenticated dashboard (Command Center or Companion) is
 * connected. Node agents and sockets that have not authenticated yet do not
 * count: they never render PRs, so background PR polling gates on this.
 */
export function hasConnectedViewers(): boolean {
  for (const [ws, state] of clients) {
    if (ws.readyState !== WebSocket.OPEN) continue;
    if (state.clientKind === 'ui' || state.clientKind === 'companion') return true;
  }
  return false;
}

export function broadcastEvent(event: string, payload: unknown): void {
  broadcast({
    type: 'event',
    event,
    payload,
    seq: ++eventSeq,
  });
}

export function broadcastPrincipalEvent(ownerId: string, event: string, payload: unknown): void {
  broadcast(
    { type: 'event', event, payload, seq: ++eventSeq },
    ownerId,
    principalOwnerGeneration(ownerId),
  );
}

export function closeSessions(predicate: (state: ClientState) => boolean): void {
  for (const state of clients.values()) {
    if (predicate(state)) state.ws.close(1008, 'authorization changed; re-authentication required');
  }
}

function installCredentialSessionInvalidation(authRuntime: GatewayAuthRuntime): void {
  if (invalidationInstalled.has(authRuntime)) return;
  invalidationInstalled.add(authRuntime);
  authRuntime.onAuthenticationPoll = () => reconcileAuthenticationSessions(authRuntime);
  authRuntime.store.onChange((change) => {
    // Allow the mutation response to flush before closing its requesting socket.
    setImmediate(() => reconcileAuthenticationSessions(authRuntime, change));
  });
}

function reconcileAuthenticationSessions(
  runtime: GatewayAuthRuntime,
  change?: CredentialStoreChange,
): void {
  nativeConversations.reconcile();
  if (change?.activationLatched) {
    closeSessions(() => true);
    return;
  }
  let faultLogged = false;
  closeSessions((state) => {
    // New sockets have no authority to withdraw. Their authentication must receive its own result.
    if (!state.authenticated && !state.authentication) return false;
    if (!change && state.authentication?.kind !== 'person-session') return false;
    try {
      const resolved = runtime.resolver.resolveSessionPrincipal(state);
      if (!resolved.ok) return true;
      return change?.changedPrincipalIds.includes(resolved.principal.id) ?? false;
    } catch (error) {
      // Unknown current authority cannot keep a subscription alive.
      if (!faultLogged) {
        console.error('[auth] session reconciliation failed: ' + (error as Error).message);
        faultLogged = true;
      }
      return true;
    }
  });
}

function sameAuthenticationSession(previous: AuthenticationRef, next?: AuthenticationRef): boolean {
  if (previous.kind === 'credential')
    return next?.kind === 'credential' && previous.credentialId === next.credentialId;
  return next?.kind === 'person-session' && previous.sessionId === next.sessionId;
}
