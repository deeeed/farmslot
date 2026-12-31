// How a CLI request to the gateway fails: on the wire, or refused by the gateway.
import type { ResponseFrame } from '@farmslot/protocol';

// A reloading gateway refuses the port, drops the upgrade or answers it with 503.
const RELOAD_FAILURE = /ECONNREFUSED|ECONNRESET|socket hang up|Unexpected server response: 503/;

/** Transport-level failure (refused/timeout/closed) — distinct from RPC errors. */
export class GatewayConnectionError extends Error {
  /** The socket never opened, so nothing was sent, and the failure is what a reload looks like. */
  readonly reconnectable: boolean;

  constructor(message: string, reconnectable = false) {
    super(message);
    this.name = 'GatewayConnectionError';
    this.reconnectable = reconnectable;
  }
}

/** What went wrong underneath; a host with several addresses has one reason per address tried. */
function connectionReasons(error: unknown): string {
  const causes: unknown[] = error instanceof AggregateError ? error.errors : [error];
  return causes
    .map((cause) => (cause instanceof Error ? cause.message : ''))
    .filter(Boolean)
    .join('; ');
}

/** A socket error with the transport's reason, such as a refusal, a reset, an HTTP status or DNS. */
export function connectionFailed(error: unknown, beforeOpen = false): GatewayConnectionError {
  const reasons = connectionReasons(error).split('; ').filter(Boolean);
  return new GatewayConnectionError(
    `Connection failed — is the gateway running?${reasons.length ? ` (${reasons.join('; ')})` : ''}`,
    beforeOpen && reasons.length > 0 && reasons.every((reason) => RELOAD_FAILURE.test(reason)),
  );
}

/** `fetch` that fails like a socket does. */
export const gatewayFetch: typeof fetch = async (input, init) => {
  try {
    return await fetch(input, init);
  } catch (error) {
    const cause = error instanceof Error ? (error.cause ?? error) : error;
    // Only a refused connection sent nothing: a proof that arrived cannot be sent twice.
    throw connectionFailed(cause, /ECONNREFUSED/.test(connectionReasons(cause)));
  }
};

/** Structured RPC failure from the gateway; userAction names the exact next command(s). */
export class GatewayRpcError extends Error {
  readonly code: string;
  readonly userAction?: string;
  readonly details?: unknown;

  constructor(message: string, code: string, userAction?: string, details?: unknown) {
    super(message);
    this.name = 'GatewayRpcError';
    this.code = code;
    this.userAction = userAction;
    this.details = details;
  }
}

export function rpcFailure(
  error: ResponseFrame['error'],
  message = 'Unknown gateway error',
  code = 'METHOD_ERROR',
): GatewayRpcError {
  return new GatewayRpcError(
    error?.message || message,
    error?.code || code,
    error?.userAction,
    error?.details,
  );
}
