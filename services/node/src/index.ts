import { readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import WebSocket from 'ws';

import { expandTilde } from '@farmslot/capabilities/fs-watch';
import {
  type Frame,
  NODE_DEVICE_METHODS,
  NODE_LINK_LIMITS,
  type NodeFsChangedPayload,
  type NodeFsWatchResult,
  NodeLinkFailure,
  type NodeStorageReport,
  PROTOCOL_VERSION,
  type RequestFrame,
  type ResponseFrame,
} from '@farmslot/protocol';
import { startServiceLogCap } from '@farmslot/protocol/node/service-log';
import { configuredNodeLinkEnabled } from '@farmslot/protocol/node/slot-by-repo';

import { handleDeviceRpc, stopAllDeviceControl } from './commands/device-rpc.js';
import { exec, resolveExecPoolDir } from './commands/exec.js';
import { parseNodeExecParams } from './commands/exec-params.js';
import { ExecRequests } from './commands/exec-requests.js';
import {
  dispatchNodeFsMediaRead,
  fsCheckIgnore,
  fsDelete,
  fsExists,
  fsHash,
  fsIsFile,
  fsList,
  fsMkdir,
  fsRead,
  fsReadBase64,
  fsReadFiles,
  fsReadText,
  fsRealpath,
  fsRename,
  fsWatchStart,
  fsWatchStop,
  fsWatchStopAll,
  fsWrite,
  fsWriteChunk,
  fsWriteFiles,
} from './commands/fs.js';
import { observeNodeNativeAccount } from './commands/native-account.js';
import { NativeNodeSessions } from './commands/native-session.js';
import {
  getResourceWatchRuntimeStats,
  type ResourceStatusChange,
  startResourceWatch,
  stopAllResourceWatches,
  stopResourceWatch,
  type WatchInstruction,
} from './commands/resource-watch.js';
import { stopAllCaptures, type StreamTransport } from './commands/screen.js';
import { sweepOwnedScrcpyForwards } from './commands/screen-android.js';
import { startScreenControlServer, stopScreenControlServer } from './commands/screen-control.js';
import { waitForRetiringCaptures } from './commands/screen-helper-process.js';
import { currentMachineCapture, isMachineCaptureIdle } from './commands/screen-macos.js';
import { handleScreenRpc } from './commands/screen-rpc.js';
import { androidTargetForSinkPrefix } from './commands/screen-sources-android.js';
import { NodeSources } from './commands/sources.js';
import { startStorageWatch, stopStorageWatch } from './commands/storage-watch.js';
import {
  collectMetrics,
  startMetricsSubscription,
  stopMetricsSubscription,
} from './commands/system-metrics.js';
import { executeTaskRuntime } from './commands/task-runtime.js';
import {
  createTerminalInputWriter,
  requireInputSequence,
  tmuxKeepsPaneOptions,
} from './commands/terminal-input.js';
import { sharedPaneInputSequenceTracker } from './commands/terminal-input-tracker.js';
import { createTerminalScroller } from './commands/terminal-scroll.js';
import * as tmux from './commands/tmux.js';
import { startTmuxWorkerWatch, stopTmuxWorkerWatch } from './commands/tmux-worker-watch.js';
import {
  startWorkspaceWatch,
  stopAllWorkspaceWatches,
  stopWorkspaceWatch,
} from './commands/workspace-watch.js';
import { NodeLinkAgent } from './link/agent.js';
import { NODE_LINK_CAPABILITIES } from './link/operations.js';
import {
  AUTH_RETRY_DELAY,
  MAX_TRANSPORT_BACKOFF,
  nodeLinkReconnectDelay,
} from './link/reconnect.js';
import { CaptureBusyRecovery, discoverCaptureCapabilities } from './capture-capabilities.js';
import { NodeDrain } from './drain.js';
import { nodeReportedFarmPaths } from './farm-paths.js';
import { resolveGatewayCredential } from './gateway-credential.js';
import {
  authenticateWhileDiscovering,
  describeHandshakeFailure,
  GatewayRequestError,
  isDeterministicHandshakeRejection,
  registerNode,
} from './gateway-handshake.js';
import { streamNativeConversation } from './native-conversation-stream.js';

// Cap the install's service log (scripts/deploy-node.sh) before registration is logged.
await startServiceLogCap(fileURLToPath(new URL('../node.log', import.meta.url)));

const GATEWAY_URL = process.env.GATEWAY_URL ?? 'ws://localhost:7777';
const MACHINE_NAME = process.env.MACHINE_NAME ?? hostname();
const farmPaths = nodeReportedFarmPaths(
  fileURLToPath(new URL('../', import.meta.url)),
  fileURLToPath(new URL('../../scripts/', import.meta.resolve('@farmslot/agent-runtime/native'))),
);
const nativeSessions = new NativeNodeSessions(MACHINE_NAME);
const sources = new NodeSources(MACHINE_NAME);
const sendTerminalInputOnce = createTerminalInputWriter(
  tmux.tmuxOutput,
  Date.now,
  sharedPaneInputSequenceTracker,
);
const scrollTerminalPane = createTerminalScroller(tmux.tmuxOutput);

const drain = new NodeDrain();
const execConnections = new Map<WebSocket, ExecRequests>();
const nodeLinkEnabled = configuredNodeLinkEnabled(MACHINE_NAME, resolveExecPoolDir());
const nodeLinks = new Map<WebSocket, NodeLinkAgent>();
type NodeLinkCloseout = { ok: true } | { ok: false; error: unknown };
const nodeLinkCloseouts = new Map<WebSocket, Promise<NodeLinkCloseout>>();
let ws: WebSocket | null = null;
let backoff = 500;
let disposed = false;
// One hint per distinct auth-rejection cause per process — the rejection
// itself still logs every cycle.
let lastAuthHint: string | null = null;
const captureRecovery = new CaptureBusyRecovery();

const NODE_OBSERVATION_CAPABILITIES = {
  workers: 1,
  files: 1,
  fileAppends: 1,
  workspace: 1,
  textReads: 1,
  batchReads: 1,
  runnerAccounts: 1,
  storage: 1,
} as const;

/** Gateway requests this daemon is still handling, on any socket: every exec and link command. */
let inFlightRequests = 0;

/** No request in flight and no macOS or Android capture running or starting. */
function idleForReconnect(): boolean {
  const capture = currentMachineCapture();
  return (
    inFlightRequests === 0 &&
    (!capture || isMachineCaptureIdle(capture)) &&
    !androidTargetForSinkPrefix('')
  );
}

/**
 * Called once capture-helper reports capture supported after this socket registered it as busy.
 * node.connect is the only capability declaration, so reconnect: the fresh handshake re-runs the
 * doctor and re-declares. A reconnect aborts in-flight requests and capture sessions, so while any
 * run it defers (returns false) and the watch re-probes later. `terminate` rather than `close`: a
 * closing socket still delivers requests whose replies would be dropped.
 */
function redeclareCapture(socket: WebSocket): boolean {
  // This socket is gone or the node is stopping: nothing left to re-declare on.
  if (ws !== socket || disposed || socket.readyState !== WebSocket.OPEN) return true;
  if (!idleForReconnect()) return false;
  console.log('[capture] capture-helper is free; reconnecting to re-declare capture capabilities');
  socket.terminate();
  return true;
}

function connect(): void {
  if (disposed) return;

  console.log(`Connecting to gateway at ${GATEWAY_URL} as "${MACHINE_NAME}"...`);
  const socket = new WebSocket(GATEWAY_URL, {
    handshakeTimeout: 5_000,
    ...(nodeLinkEnabled ? { maxPayload: NODE_LINK_LIMITS.frameBytes } : {}),
  });
  ws = socket;
  const requests = new ExecRequests();
  execConnections.set(socket, requests);

  socket.on('open', () => {
    console.log('Transport open; authenticating and registering with gateway');
    // Backoff is NOT reset here: a socket that opens and is then rejected by
    // auth or registration would otherwise retry at the floor forever
    // (observed post-ADR-051 as a 500ms spin). It resets in handshake() once
    // the gateway has ACKed node.connect.
    void handshake(socket);
  });

  socket.on('message', async (raw: Buffer) => {
    try {
      const frame: Frame = JSON.parse(raw.toString());
      if (frame.type === 'req') {
        if (disposed && frame.method !== 'exec.cancel') {
          // No handler ran: the gateway may safely wait and submit this request again.
          sendResponse(
            frame.id,
            false,
            undefined,
            'Node is shutting down.',
            'NODE_SHUTTING_DOWN',
            socket,
          );
          return;
        }
        inFlightRequests += 1;
        try {
          await drain.handle(frame, socket, sendResponse, requests, handleRequest);
        } finally {
          inFlightRequests -= 1;
        }
      }
    } catch (err) {
      console.error('Failed to handle message:', err);
    }
  });

  socket.on('close', (code, reason) => {
    const link = nodeLinks.get(socket);
    if (link)
      nodeLinkCloseouts.set(
        socket,
        link.retire().then(
          () => ({ ok: true }) as const,
          (error: unknown) => ({ ok: false, error }) as const,
        ),
      );
    const closeDetail = `(code ${code}${reason.length ? `: ${reason}` : ''})`;
    nodeLinks.delete(socket);
    void requests.close().then(() => execConnections.delete(socket));
    if (ws !== socket) {
      // A superseded socket closing late must not tear down the subscriptions
      // the current socket owns, nor schedule a second reconnect chain.
      console.log(`Superseded gateway socket closed ${closeDetail}`);
      return;
    }
    console.log(`Disconnected from gateway ${closeDetail}`);
    captureRecovery.disarm();
    nativeSessions.stopObservation();
    fsWatchStopAll();
    stopAllWorkspaceWatches();
    stopMetricsSubscription();
    void stopAllDeviceControl();
    stopAllCaptures();
    stopAllResourceWatches();
    stopStorageWatch();
    stopTmuxWorkerWatch();
    ws = null;
    scheduleReconnect();
  });

  socket.on('error', (err) => {
    console.error('WebSocket error:', err.message);
  });
}

function scheduleReconnect(): void {
  if (disposed) return;
  const delay = nodeLinkEnabled ? nodeLinkReconnectDelay(backoff) : backoff;
  console.log(`Reconnecting in ${delay}ms...`);
  setTimeout(() => connect(), delay);
  backoff = Math.min(backoff * 2, MAX_TRANSPORT_BACKOFF);
}

/**
 * auth.connect, then node.connect, on the socket this attempt owns. The node
 * is "connected" only once the gateway ACKs node.connect: auth alone does not
 * list the machine, and a registration refusal (native-owner mismatch,
 * machine assigned to another principal) used to sit silently on an open
 * socket forever. Every failure closes THIS socket and reports the gateway's
 * code and message; a socket that was superseded while awaiting never touches
 * the newer one.
 */
async function handshake(socket: WebSocket): Promise<void> {
  let step = 'authentication';
  try {
    // Re-read on every connection attempt so issued/rotated node credentials take
    // effect on reconnect without restarting the daemon.
    const credential = resolveGatewayCredential();
    const node = { machine: MACHINE_NAME, credential };
    const started = authenticateWhileDiscovering(socket, node, discoverCaptureCapabilities);
    const authentication = await started.authentication;
    step = 'registration';
    const capture = await started.discovery;
    const registered = await registerNode(socket, {
      machine: MACHINE_NAME,
      pid: process.pid,
      capabilities: capture.capabilities,
      farmPaths,
      ...nativeSessions.registration(),
      gatewayUrl: GATEWAY_URL,
      execCancellation: true,
      taskRuntime: 1,
      conditionalWrites: true,
      ...(nodeLinkEnabled ? { nodeLink: NODE_LINK_CAPABILITIES } : {}),
      terminalInputSequence: tmuxKeepsPaneOptions(tmux.TMUX_VERSION),
      observationCapabilities: NODE_OBSERVATION_CAPABILITIES,
    });
    if (ws !== socket) {
      // Superseded while awaiting: the newer socket runs its own handshake and
      // owns backoff state. Release this one without disturbing it.
      socket.close();
      return;
    }
    if (nodeLinkEnabled && registered.nodeLink?.commands !== 1)
      console.warn(
        'Persistent node-link capability is unavailable on this gateway; legacy node services remain connected.',
      );
    if (nodeLinkEnabled && registered.nodeLink?.commands === 1) {
      const principal = authentication.principal;
      if (!principal || principal.subjectKind !== 'node' || principal.generation === undefined)
        throw new GatewayRequestError(
          'NODE_LINK_IDENTITY_REQUIRED',
          'Pilot needs an issued node identity and generation.',
          'Enroll this node with its existing machine owner before enabling the pilot.',
        );
      nodeLinks.set(
        socket,
        new NodeLinkAgent(
          path.join(farmPaths.state.nodeLink, encodeURIComponent(MACHINE_NAME)),
          MACHINE_NAME,
          { principalId: principal.id, generation: principal.generation },
          () => ws === socket && socket.readyState === WebSocket.OPEN && !disposed,
          (frame, encoded = JSON.stringify(frame)) => {
            if (
              ws !== socket ||
              socket.readyState !== WebSocket.OPEN ||
              socket.bufferedAmount > NODE_LINK_LIMITS.queuedBytes
            )
              return false;
            if (Buffer.byteLength(encoded) > NODE_LINK_LIMITS.frameBytes) return false;
            socket.send(encoded);
            return true;
          },
          // A ping waits behind everything queued, so its callback means the queue was written.
          (retry) => {
            if (socket.readyState !== WebSocket.OPEN) return; // The close retires this link.
            socket.ping(undefined, undefined, (error) => {
              if (!error) retry();
            });
          },
        ),
      );
    }
    // One source owner per daemon, reannounced only on this authenticated socket.
    try {
      await nativeSessions.startObservation((message) => {
        if (ws === socket && socket.readyState === WebSocket.OPEN)
          socket.send(JSON.stringify({ type: 'event', ...message }));
      }, registered.nativeObservationExecutables);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !('code' in error) ||
        error.code !== 'NATIVE_SOURCE_UNAVAILABLE'
      )
        throw error;
      // The source failure is explicit; imperative commands keep their existing route.
      const receipt = nativeSessions.observationReceipt();
      if (receipt && ws === socket && socket.readyState === WebSocket.OPEN)
        socket.send(
          JSON.stringify({ type: 'event', event: 'node.native.observation', payload: receipt }),
        );
    }
    if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
    // Registered — this connection is healthy, so future transport drops
    // start their retry climb from the floor again, and a later auth
    // regression earns a fresh hint.
    backoff = 500;
    lastAuthHint = null;
    captureRecovery.track(capture, () => redeclareCapture(socket));
    // The deploy matches this line by pid (scripts/lib/launchd-reload.sh).
    console.log(
      `Registered with gateway as "${MACHINE_NAME}" (protocol ${PROTOCOL_VERSION}, pid ${process.pid})`,
    );
  } catch (err) {
    const failure = describeHandshakeFailure(err);
    console.error(`Gateway ${step} failed [${failure.code}]: ${failure.message}`);
    if (failure.userAction) console.error(`Next: ${failure.userAction}`);
    if (ws === socket && isDeterministicHandshakeRejection(err)) {
      // Retrying faster cannot fix these — go straight to the ceiling. The
      // credential-issue hint applies ONLY to the node-subject rejection;
      // other refusals (bad token, rate limit, owner mismatch) already carry
      // the gateway's own message, and each hint prints once per process.
      backoff = AUTH_RETRY_DELAY;
      if (/node-subject principal/i.test(failure.message) && lastAuthHint !== 'node-subject') {
        lastAuthHint = 'node-subject';
        console.error(
          `This gateway requires a node-subject credential for "${MACHINE_NAME}". ` +
            `Fix: farmslot credential issue --principal <node-principal> --subject node --machine ${MACHINE_NAME} --secret-file <private-node-file>. ` +
            `For farmdev use $HOME/.farmslot-automation/${MACHINE_NAME}-node-automation.secret and restart farmdev; ` +
            `for another local stack use <FARMSLOT_HOME>/node.secret and restart it; for a remote node use deploy-node.sh --node-token-file <private-node-file>.`,
        );
      }
    }
    // Close only the socket this attempt owns; its close handler decides
    // whether a reconnect is due.
    socket.close();
  }
}

function sendResponse(
  id: string,
  ok: boolean,
  payload?: unknown,
  error?: string,
  errorCode?: string,
  responseSocket?: WebSocket,
  details?: unknown,
): void {
  const destination = responseSocket ?? ws;
  if (!destination || destination.readyState !== WebSocket.OPEN) return;
  const frame: ResponseFrame = {
    type: 'res',
    id,
    ok,
    payload: ok ? payload : undefined,
    error: ok
      ? undefined
      : {
          code: errorCode ?? 'EXEC_ERROR',
          message: error ?? 'Unknown error',
          ...(details !== undefined ? { details } : {}),
        },
  };
  destination.send(JSON.stringify(frame));
}

// Extract a string param, throwing if missing
function requireString(params: Record<string, unknown>, key: string): string {
  const val = params[key];
  if (typeof val !== 'string') throw new Error(`Missing required string param: ${key}`);
  return val;
}

/** A file version precondition: a SHA-256 hex string, or null where the path must not exist. */
function optionalExpectedHash(
  params: Record<string, unknown>,
  absentAllowed: boolean,
): string | null | undefined {
  const value = params.expectedHash;
  if (value === undefined || typeof value === 'string' || (absentAllowed && value === null))
    return value;
  throw new Error(
    absentAllowed ? 'expectedHash must be a string or null' : 'expectedHash must be a string',
  );
}

function requireNumber(params: Record<string, unknown>, key: string): number {
  const val = params[key];
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new Error(`Missing required number param: ${key}`);
  }
  return val;
}

/** Screen frames always go to the current gateway socket (it changes on reconnect). */
const screenTransport: StreamTransport = {
  send: (frame) => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(frame);
  },
  bufferedAmount: () => ws?.bufferedAmount ?? 0,
};

function watchStorageFor(socket: WebSocket, paths: unknown): NodeStorageReport {
  if (!Array.isArray(paths) || !paths.every((entry) => typeof entry === 'string'))
    throw new Error('storage.watch.start requires a paths array of strings');
  return startStorageWatch(paths, (payload) => {
    if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ type: 'event', event: 'node.storage.changed', payload }));
  });
}

function watchResourcesFor(slotId: string, resources: WatchInstruction[]): number {
  return startResourceWatch(slotId, resources, (change: ResourceStatusChange) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(
      JSON.stringify({
        type: 'event',
        event: 'node.resource.changed',
        payload: { machine: MACHINE_NAME, ...change },
      }),
    );
  });
}

async function handleRequest(
  frame: RequestFrame,
  socket: WebSocket,
  requests: ExecRequests,
): Promise<void> {
  const params = (frame.params ?? {}) as Record<string, unknown>;
  const responseSocket =
    params.requestScoped === true ||
    frame.method === 'exec.cancel' ||
    frame.method.startsWith('node.link.')
      ? socket
      : undefined;

  try {
    if (frame.method.startsWith('node.link.')) {
      if (!nodeLinkEnabled)
        throw new NodeLinkFailure('NODE_LINK_DISABLED', 'Node-link pilot is disabled.');
      if (nodeLinkCloseouts.size) {
        // A replacement cannot admit effects until every original owner confirms cleanup.
        const closeouts = await Promise.all(nodeLinkCloseouts.values());
        if (closeouts.some((closeout) => !closeout.ok))
          throw new NodeLinkFailure(
            'NODE_LINK_CLEANUP_UNCONFIRMED',
            'Original node link cleanup needs reconciliation.',
          );
        nodeLinkCloseouts.clear();
      }
      const link = nodeLinks.get(socket);
      if (frame.method === 'node.link.status' && !link) {
        sendResponse(frame.id, true, { ready: false }, undefined, undefined, socket);
        return;
      }
      if (!link)
        throw new NodeLinkFailure(
          'NODE_LINK_NOT_READY',
          'Node link is not registered yet; no command admitted.',
        );
      const result = await link.handle(frame.method, frame.params);
      sendResponse(frame.id, true, result, undefined, undefined, socket);
      return;
    }
    switch (frame.method) {
      case 'sources.materialize': {
        const result = await sources.materialize(
          params.lock as import('@farmslot/protocol').SourceLock,
          params.patches as Record<string, string> | undefined,
        );
        sendResponse(frame.id, true, result, undefined, undefined, socket);
        break;
      }
      case 'sources.verify': {
        const result = await sources.verify(params.lock as import('@farmslot/protocol').SourceLock);
        sendResponse(frame.id, true, result, undefined, undefined, socket);
        break;
      }
      case 'sources.status': {
        sendResponse(frame.id, true, await sources.status(), undefined, undefined, socket);
        break;
      }
      case 'native.conversation.subscribe': {
        const id = requireString(params, 'subscriptionId');
        await streamNativeConversation({
          id,
          socket,
          current: () => ws === socket,
          source: {
            subscribe: (deliver) =>
              nativeSessions.subscribe(
                id,
                requireString(params, 'owner'),
                requireString(params, 'sessionId'),
                params.after as import('@farmslot/protocol').NativeConversationCursor | undefined,
                deliver,
                typeof params.leaseId === 'string' ? params.leaseId : undefined,
                typeof params.generation === 'string' ? params.generation : undefined,
              ),
            unsubscribe: () => nativeSessions.unsubscribe(id),
          },
          respond: (initial) => sendResponse(frame.id, true, initial, undefined, undefined, socket),
        });
        break;
      }
      case 'native.conversation.unsubscribe':
        nativeSessions.unsubscribe(requireString(params, 'subscriptionId'));
        sendResponse(frame.id, true, { ok: true }, undefined, undefined, socket);
        break;
      case 'native.session.metadata': {
        sendResponse(frame.id, true, nativeSessions.metadata(requireString(params, 'owner')));
        break;
      }
      case 'native.session': {
        sendResponse(
          frame.id,
          true,
          params.observe === true
            ? await nativeSessions.routeObserved(params)
            : await nativeSessions.route(params),
          undefined,
          undefined,
          socket,
        );
        break;
      }
      case 'native.observation.configure': {
        sendResponse(
          frame.id,
          true,
          await nativeSessions.configureObservation(params),
          undefined,
          undefined,
          socket,
        );
        break;
      }
      case 'native.account.observe': {
        sendResponse(
          frame.id,
          true,
          await observeNodeNativeAccount(params),
          undefined,
          undefined,
          socket,
        );
        break;
      }
      case 'task.runtime': {
        const result = await requests.run(frame.id, (signal) => executeTaskRuntime(params, signal));
        sendResponse(frame.id, true, result, undefined, undefined, socket);
        break;
      }
      case 'exec.cancel': {
        const requestId = requireString(params, 'requestId');
        sendResponse(
          frame.id,
          true,
          { cancelled: requests.cancel(requestId) },
          undefined,
          undefined,
          socket,
        );
        break;
      }
      case 'exec': {
        const request = parseNodeExecParams(params);
        const execute = (signal?: AbortSignal) =>
          exec(
            request,
            (stream, data) => {
              const destination = responseSocket ?? ws;
              if (!destination || destination.readyState !== WebSocket.OPEN) return;
              destination.send(
                JSON.stringify({
                  type: 'event',
                  event: 'node.exec.output',
                  payload: { requestId: frame.id, machine: MACHINE_NAME, stream, data },
                }),
              );
            },
            signal,
          );
        const result = request.requestScoped
          ? await requests.run(frame.id, execute)
          : await execute();
        sendResponse(frame.id, true, result, undefined, undefined, responseSocket);
        break;
      }

      case 'tmux.capture': {
        const session = requireString(params, 'session');
        const lines = typeof params.lines === 'number' ? params.lines : 200;
        const result = await tmux.capture(session, lines);
        sendResponse(frame.id, true, { lines: result });
        break;
      }

      case 'tmux.send': {
        const session = requireString(params, 'session');
        const text = requireString(params, 'text');
        const enter = typeof params.enter === 'boolean' ? params.enter : true;
        const literal = params.literal === true;
        if (params.seq !== undefined) {
          const seq = requireInputSequence(params.seq);
          const typed = await sendTerminalInputOnce(session, text, enter, seq, literal);
          sendResponse(frame.id, true, typed ? { sent: true } : { sent: true, repeat: true });
          break;
        }
        await tmux.send(session, text, enter, literal);
        sendResponse(frame.id, true, { sent: true });
        break;
      }

      case 'tmux.resize': {
        const target = requireString(params, 'target');
        const cols = requireNumber(params, 'cols');
        const rows = requireNumber(params, 'rows');
        await tmux.resizePane(target, cols, rows);
        sendResponse(frame.id, true, { resized: true });
        break;
      }

      case 'tmux.scroll': {
        const session = requireString(params, 'session');
        const result = await scrollTerminalPane(session, params.direction, params.lines);
        sendResponse(frame.id, true, result);
        break;
      }

      case 'tmux.list': {
        const sessions = await tmux.listSessions();
        sendResponse(frame.id, true, { sessions });
        break;
      }

      case 'tmux.panes': {
        const panes = await tmux.listPanes();
        sendResponse(frame.id, true, { panes });
        break;
      }

      case 'tmux.worker.watch.start': {
        const intervalMs = typeof params.intervalMs === 'number' ? params.intervalMs : undefined;
        startTmuxWorkerWatch(intervalMs, (change) => {
          if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
          socket.send(
            JSON.stringify({
              type: 'event',
              event: 'node.tmux.workers.changed',
              payload: { machine: MACHINE_NAME, ...change },
            }),
          );
        });
        sendResponse(
          frame.id,
          true,
          { watching: true, observations: 1 },
          undefined,
          undefined,
          socket,
        );
        break;
      }

      case 'tmux.worker.watch.stop': {
        stopTmuxWorkerWatch();
        sendResponse(frame.id, true, { stopped: true });
        break;
      }

      case 'fs.list': {
        const root = requireString(params, 'root');
        const relPath = requireString(params, 'relPath');
        const maxEntries =
          typeof params.maxEntries === 'number' && params.maxEntries > 0
            ? Math.floor(params.maxEntries)
            : undefined;
        const result = await fsList({
          root,
          relPath,
          noSymlinks: params.noSymlinks === true,
          maxEntries,
        });
        sendResponse(frame.id, true, result);
        break;
      }

      case 'fs.read': {
        const root = requireString(params, 'root');
        const relPath = requireString(params, 'relPath');
        const result = await fsRead({ root, relPath });
        sendResponse(frame.id, true, result);
        break;
      }

      case 'fs.readFiles': {
        const rawFiles = params.files;
        if (!Array.isArray(rawFiles)) {
          throw new Error('Missing required array param: files');
        }
        const files = rawFiles.map((entry) => {
          const file = entry as Record<string, unknown>;
          if (typeof file.root !== 'string' || typeof file.relPath !== 'string') {
            throw new Error('fs.readFiles entries require string root and relPath');
          }
          return { root: file.root, relPath: file.relPath };
        });
        sendResponse(frame.id, true, await fsReadFiles({ files }));
        break;
      }

      case 'fs.readText': {
        const root = requireString(params, 'root');
        const relPath = requireString(params, 'relPath');
        const tailBytes = typeof params.tailBytes === 'number' ? params.tailBytes : undefined;
        const result = await fsReadText({ root, relPath, tailBytes });
        sendResponse(frame.id, true, result);
        break;
      }

      case 'fs.isFile': {
        const root = requireString(params, 'root');
        const relPath = requireString(params, 'relPath');
        const result = await fsIsFile({ root, relPath });
        sendResponse(frame.id, true, result);
        break;
      }

      case 'fs.readBase64': {
        const root = requireString(params, 'root');
        const relPath = requireString(params, 'relPath');
        const maxBytes = typeof params.maxBytes === 'number' ? params.maxBytes : undefined;
        const result = await fsReadBase64({ root, relPath, maxBytes });
        sendResponse(frame.id, true, result);
        break;
      }

      case 'fs.readChunk':
      case 'fs.stat': {
        const result = await dispatchNodeFsMediaRead(
          frame.method,
          params,
          requireString,
          requireNumber,
        );
        sendResponse(frame.id, true, result);
        break;
      }

      case 'fs.writeChunk': {
        const root = requireString(params, 'root');
        const relPath = requireString(params, 'relPath');
        const offset = requireNumber(params, 'offset');
        const content = requireString(params, 'content');
        const truncate = params.truncate === true;
        const mode =
          typeof params.mode === 'number' && Number.isInteger(params.mode)
            ? params.mode
            : undefined;
        const result = await fsWriteChunk({ root, relPath, offset, content, truncate, mode });
        sendResponse(frame.id, true, result);
        break;
      }

      case 'fs.hash': {
        const root = requireString(params, 'root');
        const relPath = requireString(params, 'relPath');
        const result = await fsHash({ root, relPath });
        sendResponse(frame.id, true, result);
        break;
      }

      case 'fs.realpath': {
        const root = requireString(params, 'root');
        const relPath = requireString(params, 'relPath');
        const result = await fsRealpath({ root, relPath });
        sendResponse(frame.id, true, result);
        break;
      }

      case 'fs.write': {
        const root = requireString(params, 'root');
        const relPath = requireString(params, 'relPath');
        const content = requireString(params, 'content');
        const expectedHash = optionalExpectedHash(params, true);
        const result = await fsWrite({ root, relPath, content, expectedHash });
        sendResponse(frame.id, true, result);
        break;
      }

      case 'fs.writeFiles': {
        const root = requireString(params, 'root');
        const relPath = requireString(params, 'relPath');
        const rawFiles = params.files;
        if (!Array.isArray(rawFiles)) {
          throw new Error('Missing required array param: files');
        }
        const files = rawFiles.map((entry) => {
          const file = entry as Record<string, unknown>;
          if (typeof file.path !== 'string' || typeof file.content !== 'string') {
            throw new Error('fs.writeFiles entries require string path and content');
          }
          return {
            path: file.path,
            content: file.content,
            mode: typeof file.mode === 'number' ? file.mode : undefined,
          };
        });
        const result = await fsWriteFiles({ root, relPath, files });
        sendResponse(frame.id, true, result);
        break;
      }

      case 'fs.rename': {
        const root = requireString(params, 'root');
        const oldRelPath = requireString(params, 'oldRelPath');
        const newRelPath = requireString(params, 'newRelPath');
        const expectedHash = optionalExpectedHash(params, false);
        const result = await fsRename({ root, oldRelPath, newRelPath, expectedHash });
        sendResponse(frame.id, true, result);
        break;
      }

      case 'fs.delete': {
        const root = requireString(params, 'root');
        const relPath = requireString(params, 'relPath');
        const expectedHash = optionalExpectedHash(params, false);
        const result = await fsDelete({ root, relPath, expectedHash });
        sendResponse(frame.id, true, result);
        break;
      }

      case 'fs.mkdir': {
        const root = requireString(params, 'root');
        const relPath = requireString(params, 'relPath');
        const result = await fsMkdir({ root, relPath });
        sendResponse(frame.id, true, result);
        break;
      }

      case 'fs.exists': {
        const root = requireString(params, 'root');
        const relPath = requireString(params, 'relPath');
        const result = await fsExists({ root, relPath });
        sendResponse(frame.id, true, result);
        break;
      }

      case 'fs.checkIgnore': {
        const repoPath = requireString(params, 'repoPath');
        const names = Array.isArray((params as Record<string, unknown>).names)
          ? ((params as Record<string, unknown>).names as unknown[]).filter(
              (n): n is string => typeof n === 'string',
            )
          : [];
        const result = await fsCheckIgnore({ repoPath, names });
        sendResponse(frame.id, true, result);
        break;
      }

      case 'fs.watch': {
        const watchPath = requireString(params, 'path');
        if (params.workspace === 1) {
          const identity = {
            requestId: frame.id,
            machine: MACHINE_NAME,
            path: watchPath,
            workspace: 1,
          };
          const push = (payload: unknown) => {
            if (ws === socket && socket.readyState === WebSocket.OPEN)
              socket.send(JSON.stringify({ type: 'event', event: 'node.fs.changed', payload }));
          };
          await startWorkspaceWatch(
            frame.id,
            watchPath,
            () => push({ ...identity, kind: 'updated' }),
            (error) => push({ ...identity, kind: 'error', error: { message: error.message } }),
          );
          if (ws !== socket || socket.readyState !== WebSocket.OPEN) {
            stopWorkspaceWatch(frame.id);
            break;
          }
          sendResponse(frame.id, true, { workspace: 1, ready: true }, undefined, undefined, socket);
          break;
        }
        const observations = params.observations === 1;
        const notificationsOnly = params.notificationsOnly === 1;
        const sendChange = (payload: NodeFsChangedPayload) => {
          if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
          socket.send(
            JSON.stringify({
              type: 'event',
              event: 'node.fs.changed',
              payload,
            }),
          );
        };
        const identity = { requestId: frame.id, machine: MACHINE_NAME, path: watchPath };
        fsWatchStart(
          frame.id,
          { path: watchPath },
          (content) => sendChange({ ...identity, content }),
          observations || notificationsOnly
            ? {
                notificationsOnly,
                onUnavailable: (observation) =>
                  sendChange({ ...identity, content: '' as const, ...observation }),
              }
            : {},
        );
        let initial: NodeFsWatchResult['initial'] = undefined;
        if (observations) {
          try {
            initial = { kind: 'updated', content: await readFile(expandTilde(watchPath), 'utf-8') };
          } catch (error) {
            const failure = error as NodeJS.ErrnoException;
            initial =
              failure.code === 'ENOENT'
                ? { kind: 'deleted', content: '' }
                : {
                    kind: 'error',
                    content: '',
                    error: {
                      message: failure.message,
                      ...(failure.code ? { code: failure.code } : {}),
                    },
                  };
          }
        }
        sendResponse(
          frame.id,
          true,
          {
            watching: true,
            observations: 1,
            ...(notificationsOnly ? { notificationsOnly: 1 } : {}),
            initial,
          },
          undefined,
          undefined,
          socket,
        );
        break;
      }

      case 'fs.watch.stop': {
        const stopId = requireString(params, 'requestId');
        const stopped = stopWorkspaceWatch(stopId) || fsWatchStop(stopId);
        sendResponse(frame.id, true, { stopped });
        break;
      }

      case 'system.metrics': {
        // Keep a completed census queued for the subscribed node.metrics event; an ad-hoc
        // gauge RPC must not consume the only process sample before the gateway sees it.
        const metrics = await collectMetrics({
          consumeProcessInventory: false,
          machine: MACHINE_NAME,
        });
        sendResponse(frame.id, true, metrics);
        break;
      }

      case 'system.metrics.subscribe': {
        const interval = typeof params.intervalMs === 'number' ? params.intervalMs : 30_000;
        startMetricsSubscription(
          interval,
          (metrics) => {
            if (!ws || ws.readyState !== WebSocket.OPEN) return;
            ws.send(
              JSON.stringify({
                type: 'event',
                event: 'node.metrics',
                payload: { machine: MACHINE_NAME, metrics },
              }),
            );
          },
          MACHINE_NAME,
        );
        sendResponse(frame.id, true, { subscribed: true, intervalMs: interval });
        break;
      }

      case 'system.metrics.unsubscribe': {
        stopMetricsSubscription();
        sendResponse(frame.id, true, { unsubscribed: true });
        break;
      }

      case 'screen.subscribe':
      case 'screen.unsubscribe':
      case 'screen.requestIdr':
      case 'screen.thumbnail':
        sendResponse(frame.id, true, await handleScreenRpc(frame.method, params, screenTransport));
        break;

      case NODE_DEVICE_METHODS.start:
      case NODE_DEVICE_METHODS.input:
      case NODE_DEVICE_METHODS.stop:
      case NODE_DEVICE_METHODS.tool:
        sendResponse(frame.id, true, await handleDeviceRpc(frame.method, params));
        break;

      case 'resource.watch.start': {
        const slotId = requireString(params, 'slotId');
        const count = watchResourcesFor(slotId, params.resources as WatchInstruction[]);
        sendResponse(frame.id, true, { watching: true, count });
        break;
      }

      case 'resource.watch.stop': {
        const stopSlotId = requireString(params, 'slotId');
        stopResourceWatch(stopSlotId);
        sendResponse(frame.id, true, { stopped: true });
        break;
      }

      case 'storage.watch.start': {
        const report = watchStorageFor(socket, params.paths);
        sendResponse(frame.id, true, report, undefined, undefined, socket);
        break;
      }

      case 'health.check': {
        sendResponse(frame.id, true, {
          machine: MACHINE_NAME,
          pid: process.pid,
          uptime: process.uptime(),
          platform: process.platform,
          resourceWatches: getResourceWatchRuntimeStats(),
        });
        break;
      }

      default:
        sendResponse(frame.id, false, undefined, `Unknown method: ${frame.method}`);
    }
  } catch (err) {
    const error = err as NodeJS.ErrnoException & { details?: unknown };
    sendResponse(
      frame.id,
      false,
      undefined,
      err instanceof Error ? err.message : String(err),
      typeof error.code === 'string' ? error.code : undefined,
      responseSocket,
      error?.details,
    );
  }
}

async function shutdown(): Promise<void> {
  nativeSessions.dispose();
  if (disposed) return;
  console.log('Shutting down node...');
  disposed = true;
  captureRecovery.dispose();
  const previousCloseouts = await Promise.all(nodeLinkCloseouts.values());
  const cleanupFailures = previousCloseouts.flatMap((closeout) =>
    closeout.ok ? [] : [closeout.error],
  );
  if (cleanupFailures.length)
    throw new AggregateError(cleanupFailures, 'Node link cleanup remains unconfirmed.');
  await Promise.all([...nodeLinks.values()].map((link) => link.retire()));
  await Promise.all([...execConnections.values()].map((requests) => requests.close()));
  stopScreenControlServer();
  await stopAllDeviceControl();
  stopAllCaptures();
  // The service manager leaves this process group alone (AbandonProcessGroup, KillMode=process):
  // capture helpers must have exited, by SIGTERM or the SIGKILL after their grace, before we do.
  await waitForRetiringCaptures();
  stopAllResourceWatches();
  stopStorageWatch();
  stopTmuxWorkerWatch();
  ws?.close();
  await tmux.closeTmuxObservation();
  process.exit(0);
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  process.on(signal, () => {
    void shutdown();
  });
}

if (process.platform === 'darwin') {
  startScreenControlServer();
}

// Remove adb forwards a previous node process recorded for scrcpy. A failed sweep only
// leaves those stale loopback forwards behind, so it is logged and never blocks startup.
sweepOwnedScrcpyForwards().then(
  ({ removed }) => console.log(`[screen] scrcpy-forward-sweep removed=${removed}`),
  (err: unknown) =>
    console.warn(
      `[screen] scrcpy-forward-sweep-failed ${err instanceof Error ? err.message : String(err)}`,
    ),
);

await nativeSessions.prepareRuntime();
connect();
