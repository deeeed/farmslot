import WebSocket from 'ws';

import { runningBuild } from '@farmslot/agent-runtime/build-provenance';
import { MINIMUM_RUNTIME_VERSION, RUNTIME_VERSION } from '@farmslot/agent-runtime/version';
import {
  type Frame,
  type GatewayAuthConnectResult,
  Methods,
  MINIMUM_PROTOCOL_VERSION,
  type NativeExecutionNodeDeclaration,
  type NodeLinkCapabilities,
  type NodeNativeHostState,
  type NodeObservationCapabilities,
  type NodeRegistrationResult,
  peerVersionCompatibility,
  type PeerVersionDeclaration,
  PROTOCOL_VERSION,
  type RecipeRuntimeCapabilityDeclaration,
  type RequestFrame,
  type ResponseFrame,
} from '@farmslot/protocol';
import type { NodeFarmPaths } from '@farmslot/protocol/node/farm-paths';

import type { GatewayCredential } from './gateway-credential.js';

/**
 * Gateway request transport for the node daemon: one request, one settled
 * promise. A request settles on exactly one of: matching response frame,
 * socket close, socket error, send failure, or timeout — and removes every
 * listener it registered either way, so a rejected registration can never sit
 * silently on an open socket and a torn-down socket cannot leak handlers.
 */

export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export class GatewayRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly userAction?: string,
  ) {
    super(message);
    this.name = 'GatewayRequestError';
  }
}

/**
 * Rejections that faster retries cannot fix: the gateway evaluated the
 * credential or registration and refused it. Transport-class failures
 * (timeout, close, error) keep the normal reconnect climb.
 */
const DETERMINISTIC_REJECTION_CODES = new Set([
  'AUTH_FAILED',
  'AUTH_FORBIDDEN',
  'AUTH_RATE_LIMITED',
  'AUTH_REQUIRED',
  'AUTH_PERSON_SESSION_REQUIRED',
  'AUTH_SESSION_ENDED',
  'AUTH_RECONNECT_REQUIRED',
  'AUTH_INVALID_CLIENT',
  'INVALID_PARAMS',
  'PROTOCOL_INCOMPATIBLE',
  // Another process holds this machine id; retrying fast cannot change that.
  'NODE_ALREADY_CONNECTED',
  'NODE_LINK_IDENTITY_REQUIRED',
]);

export function isDeterministicHandshakeRejection(error: unknown): boolean {
  return error instanceof GatewayRequestError && DETERMINISTIC_REJECTION_CODES.has(error.code);
}

let requestSeq = 0;

export function sendGatewayRequest<T>(
  socket: WebSocket,
  method: string,
  params: unknown,
  options: { timeoutMs?: number } = {},
): Promise<T> {
  if (socket.readyState !== WebSocket.OPEN) {
    return Promise.reject(
      new GatewayRequestError('SOCKET_NOT_OPEN', `Gateway WebSocket is not open (${method})`),
    );
  }
  requestSeq += 1;
  const id = `${method}-${process.pid}-${requestSeq}`;
  const frame: RequestFrame = { type: 'req', id, method, params };
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const settle = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('message', onMessage);
      socket.off('close', onClose);
      socket.off('error', onError);
      outcome();
    };
    const onMessage = (raw: WebSocket.RawData) => {
      const response = responseFrameFor(id, raw);
      if (!response) return;
      if (response.ok) {
        settle(() => resolve(response.payload as T));
        return;
      }
      settle(() =>
        reject(
          new GatewayRequestError(
            response.error?.code ?? 'GATEWAY_ERROR',
            response.error?.message ?? `Gateway rejected ${method}`,
            response.error?.userAction,
          ),
        ),
      );
    };
    const onClose = (code: number, reason: Buffer) => {
      const detail = reason.length > 0 ? `${code} ${reason.toString()}` : String(code);
      settle(() =>
        reject(
          new GatewayRequestError(
            'SOCKET_CLOSED',
            `Gateway closed the connection before answering ${method} (close ${detail})`,
          ),
        ),
      );
    };
    const onError = (error: Error) => {
      settle(() =>
        reject(new GatewayRequestError('SOCKET_ERROR', `${method} failed: ${error.message}`)),
      );
    };
    const timer = setTimeout(() => {
      settle(() =>
        reject(
          new GatewayRequestError(
            'TIMEOUT',
            `Gateway did not answer ${method} within ${timeoutMs}ms`,
          ),
        ),
      );
    }, timeoutMs);

    socket.on('message', onMessage);
    socket.on('close', onClose);
    socket.on('error', onError);
    socket.send(JSON.stringify(frame), (error) => {
      if (!error) return;
      settle(() =>
        reject(new GatewayRequestError('SEND_FAILED', `${method} failed: ${error.message}`)),
      );
    });
  });
}

/**
 * The response frame for `id`, or null when this frame is something else: a
 * gateway request, an event, another request's response, or a non-JSON
 * (binary) payload. Those frames belong to the daemon's main listener; this
 * filter only asks whether the frame answers the request it was armed for.
 */
function responseFrameFor(id: string, raw: WebSocket.RawData): ResponseFrame | null {
  let parsed: Frame;
  try {
    parsed = JSON.parse(raw.toString()) as Frame;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || parsed.type !== 'res' || parsed.id !== id)
    return null;
  return parsed;
}

export interface NodeAuthenticateOptions {
  machine: string;
  credential: GatewayCredential | null;
  timeoutMs?: number;
}

/** Step one of the handshake: prove the node-subject credential. */
export function authenticateNode(
  socket: WebSocket,
  options: NodeAuthenticateOptions,
): Promise<GatewayAuthConnectResult> {
  const { credential } = options;
  return sendGatewayRequest<GatewayAuthConnectResult>(
    socket,
    Methods.AUTH_CONNECT,
    {
      clientKind: 'node',
      clientName: options.machine,
      protocolVersion: PROTOCOL_VERSION,
      ...(credential?.token ? { token: credential.token } : {}),
    },
    { timeoutMs: options.timeoutMs },
  );
}

/**
 * Sends auth.connect, then starts `discover` while its reply is pending, so discovery (whose
 * helper lookup can block the event loop) never delays the request. Both settle independently.
 */
export function authenticateWhileDiscovering<T>(
  socket: WebSocket,
  options: NodeAuthenticateOptions,
  discover: () => Promise<T>,
): { authentication: Promise<GatewayAuthConnectResult>; discovery: Promise<T> } {
  const authentication = authenticateNode(socket, options);
  return { authentication, discovery: discover() };
}

export interface NodeRegisterOptions {
  farmPaths?: NodeFarmPaths;
  machine: string;
  pid: number;
  capabilities: RecipeRuntimeCapabilityDeclaration[];
  nativeSessions?: NativeExecutionNodeDeclaration;
  execCancellation?: boolean;
  taskRuntime?: 1;
  /** The node checks `expectedHash` on file writes (ADR-009 Amendment 1). */
  conditionalWrites?: boolean;
  /** The node types a `tmux.send` carrying `seq` once per (pane, stream, n). */
  terminalInputSequence?: boolean;
  observationCapabilities?: NodeObservationCapabilities;
  nodeLink?: NodeLinkCapabilities;
  /** The URL this node dials; the gateway hands it to workers on this machine. */
  gatewayUrl?: string;
  /** Whether the detached native host still runs an older runtime than this node. */
  nativeHost?: NodeNativeHostState;
  timeoutMs?: number;
}

/** This node's build, read once: dist/.build-meta.json, or the checkout HEAD under tsx. */
const nodeBuild = runningBuild(import.meta.url);

const nodePeerVersions: PeerVersionDeclaration = {
  protocolVersion: PROTOCOL_VERSION,
  minimumProtocolVersion: MINIMUM_PROTOCOL_VERSION,
  runtimeVersion: RUNTIME_VERSION,
  minimumRuntimeVersion: MINIMUM_RUNTIME_VERSION,
};

/**
 * Step two: register the machine. The gateway only lists a node after this
 * ACK, so callers must not report "connected" before it resolves — the
 * native-owner and machine-assignment checks run here, not in auth.connect.
 */
export async function registerNode(
  socket: WebSocket,
  options: NodeRegisterOptions,
): Promise<NodeRegistrationResult> {
  const result = await sendGatewayRequest<NodeRegistrationResult>(
    socket,
    'node.connect',
    {
      machine: options.machine,
      pid: options.pid,
      ...nodePeerVersions,
      ...nodeBuild,
      ...options.nativeHost,
      resolvesSimulatorViewer: true,
      capabilities: options.capabilities,
      ...(options.farmPaths ? { farmPaths: options.farmPaths } : {}),
      ...(options.nodeLink ? { nodeLink: options.nodeLink } : {}),
      ...(options.observationCapabilities
        ? { observationCapabilities: options.observationCapabilities }
        : {}),
      ...(options.execCancellation ? { execCancellation: true } : {}),
      ...(options.taskRuntime === 1 ? { taskRuntime: 1 } : {}),
      ...(options.conditionalWrites ? { conditionalWrites: true } : {}),
      ...(options.terminalInputSequence ? { terminalInputSequence: true } : {}),
      ...(options.nativeSessions ? { nativeSessions: options.nativeSessions } : {}),
      ...(options.gatewayUrl ? { gatewayUrl: options.gatewayUrl } : {}),
    },
    { timeoutMs: options.timeoutMs },
  );
  const compatibility = peerVersionCompatibility(nodePeerVersions, result, 'node', 'gateway');
  if (compatibility.compatible === false) {
    socket.close();
    throw new GatewayRequestError(
      compatibility.status === 'invalid' ? 'INVALID_PARAMS' : 'PROTOCOL_INCOMPATIBLE',
      compatibility.reason!,
      'Update the peer whose version is below the declared supported minimum.',
    );
  }
  if (
    (result.protocolVersion !== undefined && result.protocolVersion !== PROTOCOL_VERSION) ||
    (result.runtimeVersion !== undefined && result.runtimeVersion !== RUNTIME_VERSION)
  ) {
    console.warn(
      `[node] Compatible version drift with gateway: node protocol ${PROTOCOL_VERSION} / runtime ${RUNTIME_VERSION}, ` +
        `gateway protocol ${result.protocolVersion ?? 'unknown'} / runtime ${result.runtimeVersion ?? 'unknown'} (${compatibility.status})`,
    );
  }
  return result;
}

/**
 * Operator-facing failure line. Carries the gateway's code and message (which
 * never include the credential) plus its teach-the-escape action when present.
 */
export function describeHandshakeFailure(error: unknown): {
  code: string;
  message: string;
  userAction?: string;
} {
  if (error instanceof GatewayRequestError) {
    return { code: error.code, message: error.message, userAction: error.userAction };
  }
  return { code: 'UNKNOWN', message: error instanceof Error ? error.message : String(error) };
}

/**
 * True for a member's machine that an administrator has not approved yet: nothing starts on it. The
 * gateway closes this connection when it approves, and the next one registers.
 */
export function waitsForApproval(result: NodeRegistrationResult, machine: string): boolean {
  if (!result.pending) return false;
  // The deploy matches this line by pid, like the registered one (scripts/lib/launchd-reload.sh).
  console.log(
    `Registered with gateway as "${machine}", waiting for an administrator (protocol ${PROTOCOL_VERSION}, pid ${process.pid})`,
  );
  return true;
}

/** Prints the credential-issue hint once per process, and returns the last hint printed. */
export function hintNodeSubject(
  message: string,
  machine: string,
  lastHint: string | null,
): string | null {
  if (!/node-subject principal/i.test(message) || lastHint === 'node-subject') return lastHint;
  console.error(
    `This gateway requires a node-subject credential for "${machine}". ` +
      `Fix: farmslot credential issue --principal <node-principal> --subject node --machine ${machine} --secret-file <private-node-file>. ` +
      `For farmdev use $HOME/.farmslot-automation/${machine}-node-automation.secret and restart farmdev; ` +
      `for another local stack use <FARMSLOT_HOME>/node.secret and restart it; for a remote node use deploy-node.sh --node-token-file <private-node-file>.`,
  );
  return 'node-subject';
}
