import { setTimeout as wait } from 'node:timers/promises';

import { WebSocket as NodeWebSocket } from 'ws';

import {
  type EventFrame,
  type Frame,
  type GatewayAuthConnectResult,
  PersonSessionClient,
} from '@farmslot/protocol';
import {
  measureClientRequest,
  performanceActionClass,
  PerformanceRecorder,
} from '@farmslot/protocol/performance';
import { GatewayPersonKeys } from '@farmslot/protocol/person-session-keys';

import { connectionCallTimeoutMs } from './call-timeout.js';
import {
  effectiveCredential,
  forgetRejectedPersonCredential,
  type GatewayCredential,
  presentCredential,
  type SocketCredential,
  socketCredentialFields,
  withStoredBinding,
} from './gateway-credential.js';
import {
  connectionFailed,
  GatewayConnectionError,
  gatewayFetch,
  GatewayRpcError,
  rpcFailure,
} from './gateway-errors.js';

export {
  connectionFailed,
  effectiveCredential,
  forgetRejectedPersonCredential,
  GatewayConnectionError,
  type GatewayCredential,
  GatewayRpcError,
};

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

export interface GatewayConnection {
  call<T = unknown>(method: string, params?: unknown, options?: { timeoutMs?: number }): Promise<T>;
  /** Subscribe to broadcast events; returns an unsubscribe function. */
  onEvent(handler: (event: EventFrame) => void): () => void;
  /** Fires once when the socket closes for any reason; returns an unsubscribe. */
  onClose(handler: () => void): () => void;
  /** Credentials for the gateway's HTTP endpoints, refreshed like those of this socket. */
  currentCredentials?(): ReturnType<GatewayClient['currentCredentials']>;
  close(): void;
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

  /** The gateway's HTTP sign-in routes, waiting out a reload like a socket does. */
  private readonly fetch: typeof fetch = (input, init) =>
    this.untilReconnected(() => gatewayFetch(input, init));

  async currentCredentials(
    forceRefresh = false,
  ): Promise<Pick<GatewayCredential, 'token' | 'password' | 'keys'> | null> {
    const credential = this.credential;
    if (!this.personClient && credential?.personSession) {
      let keys: GatewayPersonKeys | null = null;
      const person: PersonSessionClient = new PersonSessionClient({
        // Only `farmslot login` binds: an older CLI sharing gateways.json would lose the session.
        keys: async (session) => {
          const signer = session?.keyBound && credential.deviceSigner?.(session);
          if (signer)
            keys ??= new GatewayPersonKeys({
              url: this.url,
              clientKind: 'ui',
              signer,
              fetch: this.fetch,
            });
          return keys;
        },
        storage: {
          load: async () => withStoredBinding(credential.personSession, credential.deviceSigner),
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
            credential: accessToken ? { token: accessToken, keys: person } : null,
            reconnectWindowMs: this.reconnectWindowMs,
          }).call(method, params),
        onAccess: async (grant) => {
          const { activeConnection } = this;
          if (activeConnection)
            await person.connect(grant.accessToken, (presented) =>
              activeConnection.call('auth.connect', {
                clientKind: 'ui',
                clientName: 'farmslot-tui',
                ...presented,
              }),
            );
        },
      });
      this.personClient = person;
    }
    return this.personClient
      ? { token: await this.personClient.accessToken(forceRefresh), keys: this.personClient }
      : credential;
  }

  /** Signs in with this client's credential and returns the gateway's answer. */
  async authenticate(): Promise<GatewayAuthConnectResult> {
    const credential = await this.currentCredentials();
    return presentCredential(credential, (presented) =>
      this.callWithCredential<GatewayAuthConnectResult>(
        'auth.connect',
        {
          clientKind: 'ui',
          clientName: 'farmslot-cli',
          ...socketCredentialFields(presented),
        },
        undefined,
        null,
      ),
    );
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
    return this.untilReconnected(() => this.openAuthenticated(signal), signal);
  }

  private async openAuthenticated(signal?: AbortSignal): Promise<GatewayConnection> {
    signal?.throwIfAborted();
    return presentCredential(await this.currentCredentials(true), (credential) =>
      this.openConnection(credential, signal),
    );
  }

  private async openConnection(
    credential: SocketCredential | null,
    signal?: AbortSignal,
  ): Promise<GatewayConnection> {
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
        const fields = socketCredentialFields(credential);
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
          if (!Object.keys(fields).length) {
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
                ...fields,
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
      currentCredentials: () => this.currentCredentials(),
      call<T = unknown>(
        method: string,
        params: unknown = {},
        options?: { timeoutMs?: number },
      ): Promise<T> {
        return measureClientRequest(metrics, method, performanceActionClass(method), (received) => {
          if (closed) return Promise.reject(new GatewayConnectionError('Connection is closed'));
          const id = `tui-${++seq}`;
          const callTimeout = connectionCallTimeoutMs(method, options?.timeoutMs ?? timeout);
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
    const { personClient } = this;
    if (personClient)
      return personClient.withAccess((token) =>
        this.callWithCredential<T>(method, params, onEvent, { token, keys: personClient }),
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
    credential: GatewayCredential | null,
  ): Promise<T> {
    return measureClientRequest(
      this.performance,
      method,
      performanceActionClass(method),
      (received) =>
        this.untilReconnected(() =>
          presentCredential(credential, (presented) =>
            this.callOnce<T>(method, params, onEvent, presented, received),
          ),
        ),
    );
  }

  private callOnce<T>(
    method: string,
    params: unknown,
    onEvent: ((event: EventFrame) => void) | undefined,
    credential: SocketCredential | null,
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
        const fields = socketCredentialFields(credential);
        if (Object.keys(fields).length) {
          authPending = true;
          ws.send(
            JSON.stringify({
              type: 'req',
              id: authId,
              method: 'auth.connect',
              params: {
                clientKind: 'ui',
                clientName: 'farmslot-cli',
                ...fields,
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

        finish(() => (frame.ok ? resolve(frame.payload as T) : reject(rpcFailure(frame.error))));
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
