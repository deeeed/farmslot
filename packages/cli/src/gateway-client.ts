import { setTimeout as wait } from 'node:timers/promises';

import { WebSocket as NodeWebSocket } from 'ws';

import {
  EVAL_TRIAL_START_TIMEOUT_MS,
  type EventFrame,
  type Frame,
  hasAuthErrorCode,
  Methods,
  type PersonSessionAuth,
  PersonSessionClient,
  type ResponseFrame,
} from '@farmslot/protocol';
import {
  measureClientRequest,
  performanceActionClass,
  PerformanceRecorder,
} from '@farmslot/protocol/performance';

export interface GatewayClientOpts {
  url: string;
  timeout: number;
  /**
   * Caller-selected profile or explicit test credential.
   * Absent credentials never trigger discovery.
   */
  credential?: GatewayCredential | null;
  /** How long a call waits out a gateway reload. Absent or 0 fails at once. */
  reconnectWindowMs?: number;
}

/**
 * How long a `farmslot` command waits out a gateway reload, which takes a minute or two. It stays
 * under Claude Code's default 120 s Bash tool timeout, so a worker still gets the CLI's own failure.
 */
export const GATEWAY_RECONNECT_WINDOW_MS = 90_000;

/** `FARMSLOT_GATEWAY_RECONNECT_MS` sets a command's wait; 0 fails at once. */
export function cliReconnectWindowMs(environment: NodeJS.ProcessEnv = process.env): number {
  const configured = environment.FARMSLOT_GATEWAY_RECONNECT_MS?.trim();
  const value = Number(configured);
  return configured && Number.isFinite(value) && value >= 0 ? value : GATEWAY_RECONNECT_WINDOW_MS;
}

// A reloading gateway refuses the port, drops the upgrade or answers it with 503.
const RELOAD_FAILURE = /ECONNREFUSED|ECONNRESET|socket hang up|Unexpected server response: 503/;

/**
 * A long-lived connection's wait for one reply. A trial start outlasts the gateway's admission
 * deadline: the gateway cannot see a reply the client stopped waiting for on an open socket.
 */
export function connectionCallTimeoutMs(method: string, timeout: number): number {
  return method === Methods.EVAL_TRIAL_START
    ? Math.max(timeout, EVAL_TRIAL_START_TIMEOUT_MS)
    : timeout;
}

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

/** A socket error with the transport's reason, such as a refusal, a reset, an HTTP status or DNS. */
export function connectionFailed(error: unknown, beforeOpen = false): GatewayConnectionError {
  // A host with several addresses fails with one error per address tried.
  const causes = error instanceof AggregateError ? error.errors : [error];
  const reasons = causes
    .map((cause) => (cause instanceof Error ? cause.message : ''))
    .filter(Boolean);
  return new GatewayConnectionError(
    `Connection failed — is the gateway running?${reasons.length ? ` (${reasons.join('; ')})` : ''}`,
    beforeOpen && reasons.length > 0 && reasons.every((reason) => RELOAD_FAILURE.test(reason)),
  );
}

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

function rpcFailure(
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

export interface GatewayConnection {
  call<T = unknown>(method: string, params?: unknown, options?: { timeoutMs?: number }): Promise<T>;
  /** Subscribe to broadcast events; returns an unsubscribe function. */
  onEvent(handler: (event: EventFrame) => void): () => void;
  /** Fires once when the socket closes for any reason; returns an unsubscribe. */
  onClose(handler: () => void): () => void;
  close(): void;
}

export interface GatewayCredential {
  token?: string;
  password?: string;
  personSession?: PersonSessionAuth;
  persistPersonSession?: (value: PersonSessionAuth | null) => Promise<void>;
  forgetLegacyPerson?: () => Promise<void>;
}

export async function forgetRejectedPersonCredential(
  error: unknown,
  credential: GatewayCredential | null | undefined,
): Promise<void> {
  if (hasAuthErrorCode(error, 'AUTH_PERSON_SESSION_REQUIRED'))
    await credential?.forgetLegacyPerson?.();
}

export class GatewayClient {
  readonly performance = new PerformanceRecorder('cli');
  private url: string;
  private timeout: number;
  private credential: GatewayCredential | null;
  private personClient: PersonSessionClient | null = null;
  private activeConnection: GatewayConnection | null = null;
  private reconnectWindowMs: number;

  constructor(opts: GatewayClientOpts) {
    this.url = opts.url;
    this.timeout = opts.timeout;
    this.credential = effectiveCredential(opts.credential);
    this.reconnectWindowMs = opts.reconnectWindowMs ?? 0;
  }

  /**
   * Waits out a gateway reload by opening a new socket. Only a failure before the socket
   * opened is retried, so a sent request is never replayed.
   */
  private async untilReconnected<T>(attempt: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const deadline = Date.now() + this.reconnectWindowMs;
    for (let delay = 250, waiting = false; ; delay = Math.min(delay * 2, 5_000)) {
      signal?.throwIfAborted();
      try {
        return await attempt();
      } catch (error) {
        if (
          !(error instanceof GatewayConnectionError) ||
          !error.reconnectable ||
          Date.now() + delay > deadline
        )
          throw error;
        // Progress lines go to a terminal only (cli-machine-envelope.md).
        if (!waiting && process.stderr.isTTY)
          process.stderr.write(
            `\nfarmslot: the gateway is not accepting connections (reloading?); retrying for up to ${Math.round(this.reconnectWindowMs / 1000)}s\n`,
          );
        waiting = true;
        await wait(delay, undefined, { signal });
      }
    }
  }

  async currentCredentials(
    forceRefresh = false,
  ): Promise<{ token?: string; password?: string } | null> {
    const credential = this.credential;
    if (!this.personClient && credential?.personSession) {
      this.personClient = new PersonSessionClient({
        storage: {
          load: async () => credential.personSession ?? null,
          save: async (value) => {
            await credential.persistPersonSession?.(value);
            if (value) credential.personSession = value;
            else delete credential.personSession;
          },
        },
        request: (method, params, accessToken) =>
          new GatewayClient({
            url: this.url,
            timeout: this.timeout,
            credential: accessToken ? { token: accessToken } : null,
            reconnectWindowMs: this.reconnectWindowMs,
          }).call(method, params),
        onAccess: async (grant) => {
          if (this.activeConnection)
            await this.activeConnection.call('auth.connect', {
              clientKind: 'ui',
              clientName: 'farmslot-tui',
              token: grant.accessToken,
            });
        },
      });
    }
    return this.personClient
      ? { token: await this.personClient.accessToken(forceRefresh) }
      : credential;
  }

  async call<T = unknown>(method: string, params: unknown = {}): Promise<T> {
    return this.callWithEvents<T>(method, params);
  }

  /**
   * Long-lived authenticated connection for the TUI: multiplexes calls over
   * one socket and forwards broadcast events. One-shot commands keep using
   * per-invocation sockets via call().
   */
  connect(signal?: AbortSignal): Promise<GatewayConnection> {
    return this.untilReconnected(() => this.openConnection(signal), signal);
  }

  private async openConnection(signal?: AbortSignal): Promise<GatewayConnection> {
    signal?.throwIfAborted();
    const credential = await this.currentCredentials(true);
    signal?.throwIfAborted();
    const ws = new NodeWebSocket(this.url);
    let socketOpened = false;
    const pending = new Map<
      string,
      {
        resolve: (v: unknown) => void;
        reject: (e: Error) => void;
        received?: (bytes: number) => void;
      }
    >();
    const eventHandlers = new Set<(event: EventFrame) => void>();
    const closeHandlers = new Set<() => void>();
    let closed = false;
    let seq = 0;

    const failPending = (reason: Error) => {
      const entries = [...pending.values()];
      pending.clear();
      for (const entry of entries) entry.reject(reason);
    };

    const notifyClosed = () => {
      const handlers = [...closeHandlers];
      closeHandlers.clear();
      for (const handler of handlers) {
        try {
          handler();
        } catch {
          // A close observer must not block socket teardown or the remaining
          // observers — the connection is already gone; there is nothing the
          // client can do about a failing callback here.
        }
      }
    };

    // Persistent handlers go on before the handshake so a close during auth
    // is observed and no post-auth frame can slip past.
    ws.addEventListener('message', (evt) => {
      let frame: Frame;
      try {
        frame = JSON.parse(String(evt.data)) as Frame;
      } catch {
        // Non-JSON frames (binary capture relay) are not for this handler.
        return;
      }
      if (frame.type === 'event') {
        for (const handler of eventHandlers) handler(frame);
        return;
      }
      if (frame.type !== 'res') return;
      const entry = pending.get(frame.id);
      if (!entry) return;
      entry.received?.(Buffer.byteLength(String(evt.data)));
      pending.delete(frame.id);
      if (frame.ok) entry.resolve(frame.payload);
      else entry.reject(rpcFailure(frame.error));
    });
    ws.addEventListener('close', () => {
      closed = true;
      failPending(new GatewayConnectionError('Connection closed unexpectedly'));
      notifyClosed();
    });

    // The auth response is a regular res frame, so the persistent message
    // handler above settles the handshake through its pending-map entry.
    const authId = 'connect-auth';
    const abort = () => {
      pending.get(authId)?.reject(signal?.reason ?? new Error('Connection cancelled'));
      ws.terminate();
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        const needsAuth = Boolean(credential?.token || credential?.password);
        const opened = setTimeout(
          () => reject(new GatewayConnectionError(`Timeout — no activity for ${this.timeout}ms`)),
          this.timeout,
        );
        pending.set(authId, {
          resolve: () => {
            clearTimeout(opened);
            resolve();
          },
          reject: (err) => {
            clearTimeout(opened);
            reject(err);
          },
        });
        if (signal?.aborted) abort();
        ws.addEventListener('open', () => {
          if (signal?.aborted) return;
          socketOpened = true;
          if (!needsAuth) {
            pending.delete(authId);
            clearTimeout(opened);
            resolve();
            return;
          }
          ws.send(
            JSON.stringify({
              type: 'req',
              id: authId,
              method: 'auth.connect',
              params: {
                clientKind: 'ui',
                clientName: 'farmslot-tui',
                ...(credential?.token ? { token: credential.token } : {}),
                ...(credential?.password ? { password: credential.password } : {}),
              },
            }),
          );
        });
        ws.addEventListener('error', (event) => {
          clearTimeout(opened);
          reject(connectionFailed(event.error, !socketOpened));
        });
      });
    } catch (err) {
      // Handshake failed (timeout, refused, bad credentials): release the
      // socket so the process does not stay alive on a dead connection.
      closed = true;
      ws.close();
      await forgetRejectedPersonCredential(err, this.credential);
      throw err;
    } finally {
      signal?.removeEventListener('abort', abort);
      pending.delete(authId);
    }

    const timeout = this.timeout;
    const metrics = this.performance;
    const connection: GatewayConnection = {
      call<T = unknown>(
        method: string,
        params: unknown = {},
        options?: { timeoutMs?: number },
      ): Promise<T> {
        return measureClientRequest(metrics, method, performanceActionClass(method), (received) => {
          if (closed) {
            return Promise.reject(new GatewayConnectionError('Connection is closed'));
          }
          const id = `tui-${++seq}`;
          const callTimeout = options?.timeoutMs ?? connectionCallTimeoutMs(method, timeout);
          return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
              if (pending.delete(id)) {
                reject(new GatewayConnectionError(`Timeout — no response for ${callTimeout}ms`));
              }
            }, callTimeout);
            pending.set(id, {
              received,
              resolve: (value) => {
                clearTimeout(timer);
                resolve(value as T);
              },
              reject: (err) => {
                clearTimeout(timer);
                reject(err);
              },
            });
            ws.send(JSON.stringify({ type: 'req', id, method, params }));
          });
        });
      },
      onEvent(handler: (event: EventFrame) => void): () => void {
        eventHandlers.add(handler);
        return () => eventHandlers.delete(handler);
      },
      onClose(handler: () => void): () => void {
        if (closed) {
          handler();
          return () => {};
        }
        closeHandlers.add(handler);
        return () => closeHandlers.delete(handler);
      },
      close(): void {
        if (closed) return;
        closed = true;
        eventHandlers.clear();
        // Reject in-flight calls now — the ws 'close' event arrives async.
        failPending(new GatewayConnectionError('Connection closed'));
        notifyClosed();
        ws.close();
      },
    };
    this.activeConnection = connection;
    this.personClient?.startRefresh(() => connection.close());
    connection.onClose(() => {
      if (this.activeConnection !== connection) return;
      this.activeConnection = null;
      this.personClient?.stopRefresh();
    });
    return connection;
  }

  async callWithEvents<T = unknown>(
    method: string,
    params: unknown = {},
    onEvent?: (event: EventFrame) => void,
  ): Promise<T> {
    const credential = await this.currentCredentials();
    if (this.personClient)
      return this.personClient.withAccess((token) =>
        this.callWithCredential<T>(method, params, onEvent, { token }),
      );
    try {
      return await this.callWithCredential<T>(method, params, onEvent, credential);
    } catch (error) {
      await forgetRejectedPersonCredential(error, this.credential);
      throw error;
    }
  }

  private callWithCredential<T>(
    method: string,
    params: unknown,
    onEvent: ((event: EventFrame) => void) | undefined,
    credential: { token?: string; password?: string } | null,
  ): Promise<T> {
    return measureClientRequest(
      this.performance,
      method,
      performanceActionClass(method),
      (received) =>
        this.untilReconnected(() =>
          this.callOnce<T>(method, params, onEvent, credential, received),
        ),
    );
  }

  private callOnce<T>(
    method: string,
    params: unknown,
    onEvent: ((event: EventFrame) => void) | undefined,
    credential: { token?: string; password?: string } | null,
    received?: (bytes: number) => void,
  ): Promise<T> {
    const reqId = `cli-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    return new Promise<T>((resolve, reject) => {
      const ws = new NodeWebSocket(this.url);
      let done = false;
      let socketOpened = false;
      let timer: ReturnType<typeof setTimeout>;

      // Reset timeout on any activity — keeps streaming ops alive.
      const resetTimer = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (!done) {
            done = true;
            ws.close();
            reject(new GatewayConnectionError(`Timeout — no activity for ${this.timeout}ms`));
          }
        }, this.timeout);
      };
      // ws has no handshake limit of its own, so the timeout also covers opening the socket.
      resetTimer();

      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        fn();
        ws.close();
      };

      const sendRequest = () => {
        ws.send(JSON.stringify({ type: 'req', id: reqId, method, params }));
      };

      const authId = `${reqId}-auth`;
      let authPending = false;

      ws.addEventListener('open', () => {
        socketOpened = true;
        resetTimer();
        if (credential?.token || credential?.password) {
          authPending = true;
          ws.send(
            JSON.stringify({
              type: 'req',
              id: authId,
              method: 'auth.connect',
              params: {
                clientKind: 'ui',
                clientName: 'farmslot-cli',
                ...(credential.token ? { token: credential.token } : {}),
                ...(credential.password ? { password: credential.password } : {}),
              },
            }),
          );
          return;
        }
        sendRequest();
      });

      ws.addEventListener('message', (evt) => {
        // ws still delivers frames while closing; one after the result must not restart the timer.
        if (done) return;
        resetTimer();
        let frame: Frame;
        try {
          frame = JSON.parse(String(evt.data)) as Frame;
        } catch {
          // Non-JSON frames (binary capture relay) are not for this handler.
          return;
        }

        if (frame.type === 'event') {
          if (onEvent) onEvent(frame as EventFrame);
          return;
        }

        if (frame.type !== 'res') return;

        if (authPending && frame.id === authId) {
          authPending = false;
          if (frame.ok) {
            sendRequest();
          } else {
            finish(() =>
              reject(rpcFailure(frame.error, 'Gateway authentication failed', 'AUTH_FAILED')),
            );
          }
          return;
        }

        if (frame.id !== reqId) return;
        received?.(Buffer.byteLength(String(evt.data)));

        if (frame.ok) {
          finish(() => resolve(frame.payload as T));
        } else {
          finish(() => reject(rpcFailure(frame.error)));
        }
      });

      ws.addEventListener('error', (event) => {
        finish(() => reject(connectionFailed(event.error, !socketOpened)));
      });

      ws.addEventListener('close', () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          reject(new GatewayConnectionError('Connection closed unexpectedly'));
        }
      });
    });
  }
}

/** Only a caller-selected profile or explicit test credential authenticates. */
export function effectiveCredential(
  optCredential: GatewayCredential | null | undefined,
): GatewayCredential | null {
  return optCredential ?? null;
}
