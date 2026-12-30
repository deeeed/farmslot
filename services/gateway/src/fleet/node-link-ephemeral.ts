import {
  isNodeLinkReceipt,
  type NodeLinkCommand,
  nodeLinkCommandDeadline,
  NodeLinkFailure,
  type NodeLinkGrant,
  type NodeLinkReceipt,
} from '@farmslot/protocol';

import type { ConnectedNode } from './machine-registry.js';
import {
  assertInvocationCurrent,
  awaitNodeLinkReady,
  materializeStreamedResult,
  nodeLinkCommandParams,
  type NodeLinkLane,
  normalizeNodeLinkRpcError,
  requireInvocationNode,
} from './node-link-connection.js';
import {
  type NodeLinkInvocation,
  type PendingInvocation,
  registerActiveStream,
} from './node-link-stream.js';
import {
  closeoutWaitMs,
  commandRpcTimeoutMs,
  NODE_LINK_CANCEL_RPC_TIMEOUT_MS,
} from './node-link-timeouts.js';
import {
  NodeTransportUnavailableError,
  retireBoundNodeRequest,
  sendNodeRequest,
} from './node-rpc.js';

function buildCommand(
  { request }: PendingInvocation,
  invocation: NodeLinkInvocation,
): { command: NodeLinkCommand; grant: NodeLinkGrant } {
  const { commandId, target, authority } = invocation;
  const expiresAt =
    nodeLinkCommandDeadline(commandId) ?? Date.now() + (invocation.timeoutMs ?? 60_000);
  return {
    command: { commandId, ...request, authority, target, expiresAt },
    grant: {
      ...{ authority, target, expiresAt, operations: [request.operation] },
      ...(invocation.root ? { root: invocation.root } : {}),
      ...(request.operation === 'process.run' ? { process: request.input } : {}),
    },
  };
}

/**
 * Runs a read or terminal attachment from one request: the grant travels with the command, the
 * receipt lives in the node's memory, and neither side writes to disk. The node checks the same
 * argv, principal, lease and generation as on the durable path. Undefined when the node had no
 * capacity: it admitted nothing, so the caller uses the durable path, which waits for some.
 */
export async function invokeEphemeralNodeLink(
  held: PendingInvocation,
  invocation: NodeLinkInvocation,
  lane: NodeLinkLane,
): Promise<NodeLinkReceipt | undefined> {
  const { request } = held;
  const node = requireInvocationNode(request.operation, invocation);
  const assertCurrent = () => assertInvocationCurrent(node, invocation);
  await awaitNodeLinkReady(
    node,
    (method, params) =>
      sendNodeRequest(node, method, params, { requireSameConnection: true, timeout: 15_000 }),
    assertCurrent,
  );
  await assertCurrent();
  const { command, grant } = buildCommand(held, invocation);
  held.command = command;
  if (request.operation === 'process.run') registerActiveStream(node.ws, command.commandId, held);

  let giveUp!: (error: unknown) => void;
  const abandoned = new Promise<never>((_resolve, reject) => (giveUp = reject));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    timer = setTimeout(() => giveUp(invocation.signal?.reason), closeoutWaitMs(request));
    sendNodeRequest(node, 'node.link.cancel', command, {
      timeout: NODE_LINK_CANCEL_RPC_TIMEOUT_MS,
      requireSameConnection: true,
    }).catch(giveUp);
  };
  let requestId: string | undefined;
  const response = sendNodeRequest(
    node,
    'node.link.command',
    nodeLinkCommandParams(node, command, lane, { grant }),
    {
      timeout: commandRpcTimeoutMs(invocation.timeoutMs, request),
      requireSameConnection: true,
      onRequestId: (id) => {
        requestId = id;
      },
      onSent: () => invocation.onDispatch?.(node),
    },
  );
  invocation.signal?.addEventListener('abort', cancel, { once: true });
  let receipt: unknown;
  try {
    receipt = await Promise.race([response, abandoned]);
  } catch (error) {
    const failure = normalizeNodeLinkRpcError(error);
    if (
      failure instanceof NodeLinkFailure &&
      (failure.code === 'CAPACITY' || failure.code === 'BACKPRESSURE') &&
      failure.details?.admitted === false
    )
      return undefined;
    throw failure;
  } finally {
    clearTimeout(timer);
    invocation.signal?.removeEventListener('abort', cancel);
    // Without this an abandoned attachment would stay registered until its own long timeout.
    if (requestId)
      retireBoundNodeRequest(
        requestId,
        node.ws,
        new NodeTransportUnavailableError(node.machine, 'timeout', 'The node did not close out.'),
      );
  }
  if (!isNodeLinkReceipt(receipt) || receipt.commandId !== command.commandId)
    throw new NodeLinkFailure(
      'INVALID_RECEIPT',
      'Node did not confirm the requested command identity.',
    );
  await held.delivery;
  void closeOut(node, held, command);
  if (held.deliveryError) throw held.deliveryError;
  return materializeStreamedResult(receipt, held);
}

/** Lets the node drop the stream it kept for late acknowledgments. Nobody waits for this. */
async function closeOut(
  node: ConnectedNode,
  held: PendingInvocation,
  command: NodeLinkCommand,
): Promise<void> {
  const acknowledged = await held.acknowledgments;
  if (!held.cursor || !acknowledged.ok) return;
  try {
    await sendNodeRequest(node, 'node.link.release', command, {
      requireSameConnection: true,
      timeout: 5000,
    });
  } catch (error) {
    // The node drops settled streams by itself, and all of them when the connection ends.
    if (!(error instanceof NodeTransportUnavailableError))
      console.warn(`[node-link] ephemeral release failed: ${String(error)}`);
  }
}
