import { createHash } from 'node:crypto';

import type { WebSocket } from 'ws';

import {
  NODE_LINK_LIMITS,
  type NodeLinkCommand,
  type NodeLinkCommandEnvelope,
  NodeLinkFailure,
  type NodeLinkOperation,
  type NodeLinkOperationRequest,
  type NodeLinkReceipt,
} from '@farmslot/protocol';

import { assertCleanupCurrent } from '../core/cleanup-scope.js';

import { type ConnectedNode, getNode } from './machine-registry.js';
import { usesNodeLink } from './node-link-policy.js';
import type { NodeLinkInvocation, PendingInvocation } from './node-link-stream.js';
import { NodeExecUnconfirmedError, NodeTransportUnavailableError } from './node-rpc.js';
import { nodeLinkOffline } from './node-transport-errors.js';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export type NodeLinkLane = 'normal' | 'control';

/** Connections whose node link registered. It stays registered until the socket closes. */
const readySockets = new WeakSet<WebSocket>();
/** Settles with the status request a connection has in flight. Its error is its caller's alone. */
const statusRequests = new WeakMap<WebSocket, Promise<unknown>>();

export async function awaitNodeLinkReady(
  node: ConnectedNode,
  call: (method: string, params: unknown) => Promise<unknown>,
  assertCurrent: () => Promise<void>,
  neverSent = true,
): Promise<void> {
  if (readySockets.has(node.ws)) return;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    await assertCurrent();
    if (readySockets.has(node.ws)) return;
    const asked = statusRequests.get(node.ws);
    if (asked) {
      await asked;
      continue;
    }
    const answer = call('node.link.status', {});
    const settled = Promise.allSettled([answer]).then(() => statusRequests.delete(node.ws));
    statusRequests.set(node.ws, settled);
    const value = await answer;
    if (value && typeof value === 'object' && 'ready' in value && value.ready === true) {
      readySockets.add(node.ws);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new NodeLinkFailure(
    'NODE_LINK_NOT_READY',
    `Node ${node.machine} did not finish feature registration.`,
    neverSent ? { admitted: false } : undefined,
  );
}

/** The enrolled, connected node this invocation is bound to. */
export function requireInvocationNode(
  operation: NodeLinkOperation,
  invocation: NodeLinkInvocation,
  neverSent = true,
): ConnectedNode & Required<Pick<ConnectedNode, 'nodeLink' | 'nodePrincipal'>> {
  const { nodeId } = invocation.target;
  if (!usesNodeLink(nodeId))
    throw new NodeLinkFailure(
      'NODE_LINK_DISABLED',
      'The pool file of this machine turns its node link off (FARMSLOT_NODE_LINK_ENABLED=0).',
    );
  const refused = neverSent ? ({ admitted: false } as const) : undefined;
  const node = getNode(nodeId);
  if (!node || !node.observationAuthority?.())
    throw nodeLinkOffline(nodeId, Boolean(node), refused);
  const { nodeLink, nodePrincipal } = node;
  if (nodeLink?.commands !== 1 || !nodeLink.operations?.includes(operation) || !nodePrincipal)
    throw new NodeLinkFailure(
      'UNSUPPORTED_OPERATION',
      'Configured node link lacks this operation.',
    );
  const { executor } = invocation.authority;
  if (
    nodePrincipal.principalId !== executor.principalId ||
    nodePrincipal.generation !== executor.generation
  )
    throw new NodeLinkFailure(
      'STALE_AUTHORITY',
      'Invocation executor differs from its enrolled node.',
      refused,
    );
  // The registry's own object: callers compare it by identity to detect a replaced connection.
  return node as ConnectedNode & Required<Pick<ConnectedNode, 'nodeLink' | 'nodePrincipal'>>;
}

export async function assertInvocationCurrent(
  node: ConnectedNode,
  invocation: NodeLinkInvocation,
  neverSent = true,
): Promise<void> {
  assertCleanupCurrent();
  await invocation.assertCurrent();
  invocation.signal?.throwIfAborted();
  if (getNode(node.machine) !== node || !node.observationAuthority?.())
    throw new NodeTransportUnavailableError(
      node.machine,
      'connection-replaced',
      'Node connection changed before admission.',
      neverSent ? { admitted: false } : undefined,
    );
}

/** Puts the identity of private stdin, never its text, in the input that every retry must match. */
export function bindNodeLinkStdin(
  request: NodeLinkOperationRequest,
  stdin: string | undefined,
): NodeLinkOperationRequest {
  if (stdin === undefined || request.operation !== 'process.run') return request;
  const digest = { bytes: Buffer.byteLength(stdin), sha256: sha256(stdin) };
  return { ...request, input: { ...request.input, stdin: digest } };
}

/** What one request may carry; the rest of the frame is for its command and authority. */
const REQUEST_MAX_BYTES = NODE_LINK_LIMITS.frameBytes - 16 * 1024;

/** Serialized size of a request with the private stdin its frame also carries. */
export function nodeLinkRequestBytes(
  request: NodeLinkOperationRequest,
  stdin: string | undefined,
): number {
  const bytes =
    Buffer.byteLength(JSON.stringify(request)) +
    (stdin === undefined ? 0 : Buffer.byteLength(JSON.stringify(stdin)));
  if (bytes > REQUEST_MAX_BYTES)
    throw new NodeLinkFailure('FRAME_TOO_LARGE', 'Operation requires bounded chunks.');
  return bytes;
}

/**
 * Whether the command's envelope stays inside one frame with its grant, which names its
 * identity, and the input of a process or task, again. A larger command is authorized in a request of its own.
 */
export function inlineGrantFits(
  request: NodeLinkOperationRequest,
  { authority, target, commandId, root, stdin }: NodeLinkInvocation,
): boolean {
  const repeats = request.operation === 'process.run' || request.operation === 'task.runtime';
  const repeated = repeats ? Buffer.byteLength(JSON.stringify(request)) : 0;
  const identity = Buffer.byteLength(JSON.stringify({ authority, target, commandId, root }));
  return nodeLinkRequestBytes(request, stdin) + repeated + 2 * identity <= REQUEST_MAX_BYTES;
}

/** `node.link.command` parameters: older nodes accept only what they advertise. */
export function nodeLinkCommandParams(
  node: ConnectedNode,
  command: NodeLinkCommand,
  lane: NodeLinkLane,
  { grant, durable, stdin }: Pick<NodeLinkCommandEnvelope, 'grant' | 'durable' | 'stdin'>,
): NodeLinkCommand | NodeLinkCommandEnvelope {
  const streams = command.operation === 'process.run' || command.operation === 'task.runtime';
  const envelope: NodeLinkCommandEnvelope = {
    command,
    ...(lane === 'control' && node.nodeLink?.priority === 1 ? { priority: 'control' } : {}),
    ...(grant ? { grant } : {}),
    ...(grant && durable ? { durable } : {}),
    ...(streams && node.nodeLink?.streamWindow === 1
      ? { streamWindow: NODE_LINK_LIMITS.streamWindowMaxBytes }
      : {}),
    ...(stdin !== undefined ? { stdin } : {}),
  };
  return Object.keys(envelope).length > 1 ? envelope : command;
}

export function normalizeNodeLinkRpcError(
  error: unknown,
  defaultDetails?: { admitted: false },
): unknown {
  if (error instanceof NodeLinkFailure) {
    return error.details?.admitted !== false && defaultDetails
      ? new NodeLinkFailure(error.code, error.message, { ...error.details, ...defaultDetails })
      : error;
  }
  if (error instanceof NodeExecUnconfirmedError || !(error instanceof Error)) {
    return error;
  }
  if (error instanceof NodeTransportUnavailableError) {
    return defaultDetails?.admitted === false && error.admitted !== false
      ? new NodeTransportUnavailableError(error.machine, error.reason, error.message, {
          cause: error,
          admitted: false,
        })
      : error;
  }
  const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  if (!code) return error;
  const rawDetails = 'details' in error ? error.details : undefined;
  const details =
    rawDetails &&
    typeof rawDetails === 'object' &&
    'admitted' in rawDetails &&
    rawDetails.admitted === false
      ? ({ admitted: false } as const)
      : defaultDetails;
  return new NodeLinkFailure(code, error.message, details);
}

/** A large result arrives as its stream plus a digest; the receipt gets the checked text. */
export function materializeStreamedResult(
  receipt: NodeLinkReceipt,
  pending: PendingInvocation | undefined,
): NodeLinkReceipt {
  const result = receipt.result;
  if (
    receipt.state === 'completed' &&
    result &&
    typeof result === 'object' &&
    'kind' in result &&
    result.kind === 'streamed-process-result'
  ) {
    if (
      !pending ||
      !('stdout' in result) ||
      !('stderr' in result) ||
      !('exitCode' in result) ||
      typeof result.exitCode !== 'number'
    )
      throw new NodeLinkFailure(
        'RESULT_EXPIRED',
        'Retained execution outcome has no complete output projection.',
      );
    const materialize = (stream: 'stdout' | 'stderr', expected: unknown) => {
      const text = pending.output[stream].join('');
      if (
        !expected ||
        typeof expected !== 'object' ||
        !('bytes' in expected) ||
        !('sha256' in expected) ||
        expected.bytes !== Buffer.byteLength(text) ||
        expected.sha256 !== sha256(text)
      )
        throw new NodeLinkFailure(
          'RESULT_EXPIRED',
          'Output window is incomplete; reconcile the known outcome without replay.',
        );
      return text;
    };
    return {
      ...receipt,
      result: {
        exitCode: result.exitCode,
        stdout: materialize('stdout', result.stdout),
        stderr: materialize('stderr', result.stderr),
      },
    };
  }
  return receipt;
}
