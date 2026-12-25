import { isDeepStrictEqual } from 'node:util';

import type { WebSocket } from 'ws';

import {
  NODE_LINK_LIMITS,
  type NodeLinkAuthority,
  type NodeLinkCommand,
  type NodeLinkCursor,
  NodeLinkFailure,
  type NodeLinkOperationRequest,
  type NodeLinkReceipt,
  type NodeLinkTarget,
} from '@farmslot/protocol';

import { type ConnectedNode, getNode } from './machine-registry.js';
import { NodeTransportUnavailableError, sendNodeRequest } from './node-rpc.js';

export interface NodeLinkInvocation {
  /** Domain-owned stable key, including its existing workspace/operation generation. */
  commandId: string;
  target: NodeLinkTarget;
  authority: NodeLinkAuthority;
  root?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Private process stdin: sent beside the command and never saved with it. */
  stdin?: string;
  /** Opt interactive terminal setup probes into the reserved control lane. */
  lane?: 'control' | 'normal';
  /**
   * `ephemeral`: a read or terminal attachment (`isEphemeralNodeLinkRequest`) that needs no
   * durable receipt. Ignored for other requests and for nodes without the capability.
   */
  mode?: 'durable' | 'ephemeral';
  assertCurrent(): void | Promise<void>;
  onDispatch?(node: ConnectedNode): void;
  onStarted?(command: NodeLinkCommand): void;
  onOutput?(stream: 'stdout' | 'stderr', text: string): void;
  onReset?(snapshot: unknown): void;
}

export interface PendingInvocation {
  request: NodeLinkOperationRequest;
  target: NodeLinkTarget;
  authority: NodeLinkAuthority;
  result: Promise<NodeLinkReceipt>;
  cursor?: NodeLinkCursor;
  pendingAckCursor?: NodeLinkCursor;
  ackDraining?: boolean;
  acknowledgments: Promise<{ ok: true } | { ok: false; error: unknown }>;
  command?: NodeLinkCommand;
  streamSocket?: WebSocket;
  deliveryError?: unknown;
  controller: AbortController;
  assertCurrent: NodeLinkInvocation['assertCurrent'];
  delivery: Promise<void>;
  queuedDeliveryBytes: number;
  output: { stdout: string[]; stderr: string[]; bytes: number };
  onStarted?: NodeLinkInvocation['onStarted'];
  onOutput?: NodeLinkInvocation['onOutput'];
  onReset?: NodeLinkInvocation['onReset'];
}
/** Output waiting to be applied. A node keeps to its window, so only a faulty one gets here. */
const STREAM_QUEUE_BYTES = 2 * NODE_LINK_LIMITS.streamWindowMaxBytes;

export const pendingInvocations = new Map<string, PendingInvocation>();
const activeStreamsBySocket = new WeakMap<WebSocket, Map<string, PendingInvocation>>();

export function registerActiveStream(
  socket: WebSocket,
  commandId: string,
  held: PendingInvocation,
): void {
  let byCommand = activeStreamsBySocket.get(socket);
  if (!byCommand) {
    byCommand = new Map();
    activeStreamsBySocket.set(socket, byCommand);
  }
  byCommand.set(commandId, held);
  held.streamSocket = socket;
}

export function unregisterActiveStream(held: PendingInvocation, commandId: string): void {
  if (!held.streamSocket) return;
  const byCommand = activeStreamsBySocket.get(held.streamSocket);
  if (byCommand?.get(commandId) === held) {
    byCommand.delete(commandId);
    if (byCommand.size === 0) activeStreamsBySocket.delete(held.streamSocket);
  }
  held.streamSocket = undefined;
}

/** Serialize application after the domain owner rechecks its lease, not merely its socket. */
export function acceptNodeLinkStream(
  socket: WebSocket,
  value: unknown,
  bytes = Buffer.byteLength(JSON.stringify(value)),
): Promise<boolean> {
  const candidate = streamCandidate(socket, value);
  if (!candidate || candidate.deliveryError) return Promise.resolve(false);
  if (candidate.queuedDeliveryBytes + bytes > STREAM_QUEUE_BYTES) {
    candidate.deliveryError = new NodeLinkFailure(
      'STREAM_BACKPRESSURE',
      'Authorized stream application queue is full.',
    );
    candidate.controller.abort(candidate.deliveryError);
    return Promise.resolve(false);
  }
  candidate.queuedDeliveryBytes += bytes;
  const applied = candidate.delivery.then(async () => {
    try {
      if (candidate.deliveryError) return false;
      await candidate.assertCurrent();
      return applyNodeLinkStream(socket, value);
    } finally {
      candidate.queuedDeliveryBytes -= bytes;
    }
  });
  const handled = applied.catch((error: unknown) => {
    candidate.deliveryError ??= error;
    candidate.controller.abort(candidate.deliveryError);
    return false;
  });
  candidate.delivery = handled.then(() => undefined);
  return handled;
}

function streamCandidate(socket: WebSocket, value: unknown): PendingInvocation | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const payload = value as Record<string, unknown>;
  const frame = payload.kind === 'frame' ? payload.frame : undefined;
  const data = frame && typeof frame === 'object' && 'payload' in frame ? frame.payload : undefined;
  const commandId =
    data && typeof data === 'object' && 'commandId' in data ? data.commandId : payload.commandId;
  if (typeof commandId !== 'string') return undefined;
  const held = activeStreamsBySocket.get(socket)?.get(commandId);
  if (!held) return undefined;
  const node = getNode(held.target.nodeId);
  return node?.ws === socket && node.observationAuthority?.() ? held : undefined;
}

interface StreamFrame {
  cursor: NodeLinkCursor;
  stream: 'stdout' | 'stderr';
  text: string;
  started: boolean;
}

function parseCursor(value: unknown): NodeLinkCursor | undefined {
  if (!value || typeof value !== 'object') return undefined;
  if (!('streamId' in value) || typeof value.streamId !== 'string') return undefined;
  if (!('incarnation' in value) || typeof value.incarnation !== 'string') return undefined;
  if (!('offset' in value) || typeof value.offset !== 'number') return undefined;
  if (!Number.isSafeInteger(value.offset) || value.offset < 0) return undefined;
  return { streamId: value.streamId, incarnation: value.incarnation, offset: value.offset };
}

/** A frame for exactly this operation; anything else is ignored. */
function parseFrame(candidate: PendingInvocation, frame: unknown): StreamFrame | undefined {
  const cursor = parseCursor(frame);
  if (!cursor || cursor.offset < 1 || !frame || typeof frame !== 'object') return undefined;
  if (!('target' in frame) || !isDeepStrictEqual(frame.target, candidate.target)) return undefined;
  if (!('authority' in frame) || !isDeepStrictEqual(frame.authority, candidate.authority))
    return undefined;
  const data = 'payload' in frame ? frame.payload : undefined;
  if (!data || typeof data !== 'object' || !('text' in data) || !('stream' in data))
    return undefined;
  const { text, stream } = data;
  if (typeof text !== 'string' || (stream !== 'stdout' && stream !== 'stderr')) return undefined;
  return { cursor, text, stream, started: 'kind' in data && data.kind === 'started' };
}

function outputLimit(request: NodeLinkOperationRequest): number {
  if (request.operation === 'process.run') return request.input.maxOutputBytes;
  return request.operation === 'task.runtime' ? 8 * 1024 * 1024 : 0;
}

/** Keeps the output of a command for its result; a terminal's is only passed on. */
function collectOutput(candidate: PendingInvocation, { stream, text }: StreamFrame): void {
  const { request, output } = candidate;
  if (request.operation === 'process.run' && request.input.terminal) return;
  output.bytes += Buffer.byteLength(text);
  if (output.bytes > outputLimit(request))
    throw new NodeLinkFailure('RESULT_TOO_LARGE', 'Output exceeded its approved bound.');
  output[stream].push(text);
}

/** False when the frame is not this operation's. Throws when delivery cannot go on. */
function applyFrame(candidate: PendingInvocation, value: unknown): boolean {
  const frame = parseFrame(candidate, value);
  if (!frame) return false;
  const { cursor } = frame;
  const last = candidate.cursor;
  if (last && (last.streamId !== cursor.streamId || last.incarnation !== cursor.incarnation))
    throw new NodeLinkFailure('SOURCE_REPLACED', 'Output needs a bounded snapshot.');
  if (last && cursor.offset <= last.offset) return true;
  if (cursor.offset !== (last?.offset ?? 0) + 1)
    throw new NodeLinkFailure(
      'STREAM_GAP',
      'Output is not contiguous; resynchronize before applying it.',
    );
  if (frame.started && !candidate.command) return false;
  collectOutput(candidate, frame);
  if (frame.started) candidate.onStarted?.(candidate.command!);
  else candidate.onOutput?.(frame.stream, frame.text);
  candidate.cursor = cursor;
  return true;
}

function applyReset(candidate: PendingInvocation, value: unknown, snapshot: unknown): boolean {
  const cursor = parseCursor(value);
  if (!cursor) return false;
  if (!candidate.onReset)
    throw new NodeLinkFailure(
      'STREAM_RESET_REQUIRED',
      'Output consumer must replace its projection from the snapshot.',
    );
  candidate.onReset(snapshot);
  candidate.cursor = cursor;
  return true;
}

/** Only the currently enrolled socket can publish into its pending authorized operation. */
function applyNodeLinkStream(socket: WebSocket, value: unknown): boolean {
  const candidate = streamCandidate(socket, value);
  if (!candidate || candidate.deliveryError) return false;
  const payload = value as {
    kind?: unknown;
    frame?: unknown;
    cursor?: unknown;
    snapshot?: unknown;
  };
  const before = candidate.cursor;
  try {
    const applied =
      payload.kind === 'frame'
        ? applyFrame(candidate, payload.frame)
        : payload.kind === 'reset' && applyReset(candidate, payload.cursor, payload.snapshot);
    if (!applied) return false;
  } catch (error) {
    candidate.deliveryError = error;
    candidate.controller.abort(error);
    return false;
  }
  if (!candidate.cursor || candidate.cursor === before) return true; // A repeated frame.
  const node = getNode(candidate.target.nodeId);
  if (!node || node.ws !== socket || !candidate.command) return false;
  scheduleStreamAck(candidate, node, candidate.command, candidate.cursor);
  return true;
}

/** `node.link.ack` is cumulative on the node, so coalescing queued cursors avoids one serial RTT per 8 KiB frame. */
function scheduleStreamAck(
  candidate: PendingInvocation,
  node: ConnectedNode,
  command: NodeLinkCommand,
  cursor: NodeLinkCursor,
): void {
  candidate.pendingAckCursor = cursor;
  if (candidate.ackDraining) return;
  candidate.ackDraining = true;
  candidate.acknowledgments = candidate.acknowledgments.then(async (previous) => {
    if (!previous.ok) {
      candidate.ackDraining = false;
      return previous;
    }
    try {
      while (candidate.pendingAckCursor) {
        const ackCursor = candidate.pendingAckCursor;
        candidate.pendingAckCursor = undefined;
        await sendNodeRequest(
          node,
          'node.link.ack',
          { command, cursor: ackCursor },
          { requireSameConnection: true },
        );
      }
      return { ok: true } as const;
    } catch (error) {
      const ackError =
        error instanceof NodeTransportUnavailableError && error.admitted === false
          ? new NodeTransportUnavailableError(
              error.machine,
              'disconnected',
              `Stream acknowledgment failed after command admission: ${error.message}`,
              { cause: error },
            )
          : error;
      candidate.deliveryError = ackError;
      candidate.controller.abort(ackError);
      return { ok: false, error: ackError } as const;
    } finally {
      candidate.ackDraining = false;
    }
  });
}
