// node-transport-errors.ts: typed node transport failures, never remote command verdicts.
import type { WebSocket } from 'ws';

import { NodeLinkFailure } from '@farmslot/protocol';

/**
 * The node RPC deadline elapsed before the node answered.
 *
 * A fact about the TRANSPORT, not about whatever was being asked. Callers that
 * classify a remote probe need to tell it apart from a real verdict: a runner
 * liveness probe that never got an answer says nothing about that runner's
 * recovery capability, and reporting it as one turned a loaded machine into a
 * permanent-looking refusal (MANUAL-000121).
 *
 * Typed rather than matched on the message, so the classification survives a
 * reworded error.
 */
export type NodeTransportUnavailableReason =
  | 'not-connected'
  | 'disconnected'
  | 'timeout'
  | 'connection-replaced';

export interface NodeTransportUnavailableOptions extends ErrorOptions {
  /** Set to false only when the transport proves no command was dispatched to the node. */
  admitted?: false;
  /** Set to true when earlier chunks settled and the failing chunk was definitively refused before dispatch. */
  writerStopped?: true;
}

/** Transport evidence only; arbitrary remote command errors never instantiate this error. */
export class NodeTransportUnavailableError extends Error {
  readonly code = 'NODE_TRANSPORT_UNAVAILABLE';
  readonly admitted?: false;
  readonly writerStopped?: true;
  constructor(
    readonly machine: string,
    readonly reason: NodeTransportUnavailableReason,
    message: string,
    options?: NodeTransportUnavailableOptions,
  ) {
    super(message, options);
    this.name = 'NodeTransportUnavailableError';
    if (options?.admitted === false) this.admitted = false;
    if (options?.writerStopped === true) this.writerStopped = true;
  }
}

/**
 * A machine on its node link whose node is not usable now. Nothing retries the request over SSH.
 * `admitted: false` only when this request certainly never reached the node.
 */
export function nodeLinkOffline(
  machine: string,
  connected: boolean,
  options?: { admitted: false },
): NodeTransportUnavailableError {
  return new NodeTransportUnavailableError(
    machine,
    connected ? 'disconnected' : 'not-connected',
    `Node ${machine} is offline: it has no usable connection to this gateway, and the gateway does not use SSH instead. Next: start the node on ${machine}, or repair it with scripts/deploy-node.sh ${machine}, then retry.`,
    options,
  );
}

/** A remote machine whose pool file turns its node link off. Nothing uses SSH instead. */
export function nodeLinkDisabled(machine: string): NodeLinkFailure {
  return new NodeLinkFailure(
    'NODE_LINK_DISABLED',
    `The pool file of ${machine} turns its node link off (FARMSLOT_NODE_LINK_ENABLED=0), and the gateway does not use SSH instead. Next: remove that setting on the gateway and the node, restart the node, then retry.`,
  );
}

/** The authenticated daemon rejected admission before executing the request. */
export class NodeRequestNotAcceptedError extends NodeTransportUnavailableError {
  constructor(machine: string, state: 'stopping' | 'draining' = 'stopping') {
    super(machine, 'not-connected', `Node ${machine} is ${state}; request was not accepted`, {
      admitted: false,
    });
    this.name = 'NodeRequestNotAcceptedError';
  }
}

/** The node refused the request before running it: shutting down or draining. */
export function isNodeRequestNotAcceptedError(error: unknown): boolean {
  return error instanceof NodeRequestNotAcceptedError;
}

export function isNodeTransportUnavailableError(
  error: unknown,
): error is NodeTransportUnavailableError {
  return error instanceof NodeTransportUnavailableError;
}

export class NodeRpcTimeoutError extends NodeTransportUnavailableError {
  constructor(
    machine: string,
    readonly timeoutMs: number,
    detail = '',
  ) {
    super(machine, 'timeout', `Node ${machine} timeout after ${timeoutMs}ms${detail}`);
    this.name = 'NodeRpcTimeoutError';
  }
}

/** The command was sent, but its original connection did not confirm process closeout. */
export class NodeExecUnconfirmedError extends NodeTransportUnavailableError {
  readonly #executionConnection: WebSocket | undefined;

  constructor(
    machine: string,
    readonly requestId: string,
    reason: NodeTransportUnavailableReason,
    executionConnection?: WebSocket,
    /** Settles when the node later delivers this execution's result on its original connection. */
    readonly closeout: Promise<void> = new Promise(() => {}),
    cause?: Error,
  ) {
    super(
      machine,
      reason,
      `Execution ${requestId} on ${machine} has unconfirmed closeout (${reason}); preserve its resources until verified.` +
        (cause ? ` ${cause.message}` : ''),
      cause ? { cause } : undefined,
    );
    this.name = 'NodeExecUnconfirmedError';
    this.#executionConnection = executionConnection;
  }

  get executionConnection(): WebSocket | undefined {
    return this.#executionConnection;
  }
}
