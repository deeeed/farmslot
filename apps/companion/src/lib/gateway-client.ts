import { type GatewaySocket, openGatewaySocket } from '@farmslot/mobile-websocket';
import {
  type EventFrame,
  Events,
  type Frame,
  type GatewayAuthConnectResult,
  GatewayRecovery,
  hasAuthErrorCode,
  Methods,
  type PersonDeviceSession,
  PersonSessionClient,
  PersonSessionEndedError,
  type RequestFrame,
  type ResourceObserversReplaceParams,
  type ResourceObserversReplaceResult,
  type ResponseFrame,
  type SelfPrincipalSummary,
  SocketOpenGate,
} from '@farmslot/protocol';
import {
  createNativeConversationTransport,
  requestResourceRead,
  type ResourceConnectionReason,
  type ResourceReadMethod,
  type ResourceReadOptions,
  type ResourceReadResult,
  resourceReadTimeout,
} from '@farmslot/protocol/client-cache';
import {
  isPerformanceMethod,
  measureClientRequest,
  type PerformanceActionClass,
  performanceActionClass,
  PerformanceRecorder,
  PerformanceReporter,
  utf8ByteLength,
} from '@farmslot/protocol/performance';

import { BackgroundLifecycleController, COMPANION_BACKGROUND_GRACE_MS } from './background-grace';
import {
  classifyAuthFailure,
  getErrorMessage,
  isAuthenticationEntry,
  notifySubscribers,
  recordDevEventTelemetry,
  recordDevRpcResponseTelemetry,
  rethrowAsync,
} from './gateway-client-utils';
import { gatewaySupportsPing } from './gateway-connection-test';
import { connectionWaitTerminalError } from './gateway-connection-wait';
import { gatewayDeviceKeys, type SocketAuthenticator } from './gateway-device-keys';
import {
  type GatewayAuthCredentials,
  type GatewayHttpAuthHeaders,
  gatewayHttpAuthHeaders,
} from './gateway-http-auth';
import { nativeCollectionReadTimeout } from './gateway-run-sync';
import { createOfflineClientStoreBaseline } from './offline-client-store-baseline';
import { inputSequenceOf, type TerminalInputSequencing } from './terminal-input-queue';
import {
  type WorkspaceAccess,
  workspaceAccessFromAuth,
  workspaceAllowsEvent,
  workspaceAllowsMethod,
} from './workspace-access';
import { WsResourceChangeCoalescer } from './ws-resource-coalescer';

export { COMPANION_BACKGROUND_GRACE_MS };
export {
  type GatewayConnectionTestResult,
  signOutGatewayDevice,
  testGatewayConnection,
} from './gateway-connection-test';
export {
  type GatewayAuthCredentials,
  type GatewayHttpAuthHeaders,
  gatewayHttpAuthHeaders,
} from './gateway-http-auth';

export type ConnectionState = 'connecting' | 'connected' | 'disconnected';
type EventCallback = (payload: unknown) => void;
type ConnectionCallback = (state: ConnectionState) => void;

interface PendingRequest {
  method: string;
  received?: (bytes: number) => void;
  resolve: (payload: unknown) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  includeResourceState?: boolean;
  cleanup?: () => void;
}

export interface GatewayRequestOptions extends ResourceReadOptions {
  /** Recheck caller lifetime after authentication/reconnection waits, before writing the frame. */
  assertCurrent?: () => void;
  /**
   * Called once the request frame is written to the socket. A failure before it means the gateway
   * never got the request; after it, the gateway may have applied it.
   */
  onSent?: () => void;
}

const DEFAULT_TIMEOUT = 15_000;
export class GatewayClient {
  readonly performance = new PerformanceRecorder('companion');
  private readonly performanceReporter = new PerformanceReporter(
    this.performance,
    () =>
      this.lastAuthentication?.capabilities.performanceDiagnostics === 1 &&
      this.ws?.readyState === WebSocket.OPEN,
    (report) => this.request(Methods.GATEWAY_PERFORMANCE_REPORT, report),
  );

  private resourceReason?: ResourceConnectionReason;
  get resourceConnectionReason() {
    return this.resourceReason;
  }
  private lastAuthentication?: GatewayAuthConnectResult;
  get authenticatedConnection(): GatewayAuthConnectResult | undefined {
    return this.lastAuthentication;
  }
  get resourceChanges() {
    return this.lastAuthentication?.capabilities.resourceChanges;
  }
  /** Measurement only; production builds do not allocate or run the byte counter. */
  readonly offlineBaseline =
    typeof __DEV__ !== 'undefined' && __DEV__
      ? createOfflineClientStoreBaseline(() => this.ws?.close(1000, 'Reconnect measurement'))
      : undefined;
  private ws: GatewaySocket | null = null;
  private wsReady: { socket: GatewaySocket; gate: SocketOpenGate } | null = null;
  private state: ConnectionState = 'disconnected';
  private reqId = 0;
  private pending = new Map<string, PendingRequest>();
  private eventSubs = new Map<string, Set<EventCallback>>();
  private connSubs = new Set<ConnectionCallback>();
  private readonly resourceCoalescer = new WsResourceChangeCoalescer((payload) =>
    this.dispatchEvent(Events.RESOURCE_CHANGED, payload),
  );
  private preparingConnection: object | null = null;
  private readonly heartbeatSubs = new Set<(latencyMs: number, completedAt: number) => void>();
  onHeartbeat(callback: (latencyMs: number, completedAt: number) => void): () => void {
    this.heartbeatSubs.add(callback);
    return () => this.heartbeatSubs.delete(callback);
  }
  private readonly recovery = new GatewayRecovery({
    enabled: () => this.recoveryEnabled,
    connect: () => this.connect(),
    retire: () => {
      this.rejectAllPending('Gateway is unreachable');
      this.closeCurrentSocket();
      this.invalidateTransportCapability();
      this.setState('disconnected');
    },
    canProbe: () => this.pingSupported === true,
    ping: () => this.requestRaw(Methods.GATEWAY_PING, {}, null),
    onResponse: (latencyMs, completedAt) => {
      for (const callback of this.heartbeatSubs) {
        try {
          callback(latencyMs, completedAt);
        } catch (error) {
          rethrowAsync(error);
        }
      }
    },
  });
  readonly outage = this.recovery.outage;
  get recoveryEnabled(): boolean {
    return (
      !this.disposed &&
      !this.background.isPaused &&
      !this.authRequired &&
      !this.preparingConnection &&
      Boolean(this.url)
    );
  }
  wake(): void {
    this.recovery.wake();
  }
  private url: string;
  private auth: GatewayAuthCredentials;
  private personSession: PersonSessionClient | null = null;
  private authRequired = false;

  get personDeviceSession(): PersonDeviceSession | null {
    return this.personSession?.session ?? null;
  }

  async clearAccountSession(): Promise<void> {
    await this.personSession?.signOut();
    await this.personSession?.dispose();
    this.personSession = null;
    // Offline sign-out changes authority even when the transport state stays disconnected.
    this.setState(this.state, true, 'sign-out');
  }

  get httpAuthHeaders(): GatewayHttpAuthHeaders {
    return this.access === 'none' ? {} : gatewayHttpAuthHeaders(this.auth);
  }

  private configurePersonSession(): void {
    const storage = this.auth.sessionStorage;
    this.personSession = storage
      ? new PersonSessionClient({
          storage,
          keys: gatewayDeviceKeys(this.url),
          request: async (method, params, accessToken) => {
            if (accessToken) await this.acceptAccess(accessToken);
            return this.requestRaw(method, params);
          },
          onAccess: async (grant) => {
            this.auth.token = grant.accessToken;
            delete this.auth.password;
            this.auth.personSessionRequired = true;
            this.auth.explicitPersonSignIn = false;
            if (this.state === 'connected') await this.acceptAccess(grant.accessToken);
          },
        })
      : null;
  }

  /** Signs another socket of this app in as this client, such as one for device video. */
  readonly authenticateSocket: SocketAuthenticator = (send) => {
    const session = this.personSession;
    if (session?.session)
      return session.withAccess((accessToken) => session.connect(accessToken, send));
    const { token, password } = this.auth;
    return send({ ...(token ? { token } : {}), ...(password ? { password } : {}) });
  };

  private async acceptAccess(token: string): Promise<GatewayAuthConnectResult> {
    if (!this.personSession) throw new PersonSessionEndedError();
    const socket = this.ws;
    const result = await this.personSession.connect(token, async (credential) => {
      // Getting a ticket takes time; it must not reach a socket opened meanwhile.
      if (socket !== this.ws) throw new Error('Gateway connection changed during sign-in.');
      return this.requestRaw<GatewayAuthConnectResult>(Methods.AUTH_CONNECT, {
        clientKind: 'companion',
        ...credential,
      });
    });
    this.lastAuthentication = result;
    this.auth.token = token;
    this.principal = result.principal ?? null;
    this.access = workspaceAccessFromAuth(result);
    this.pingSupported = gatewaySupportsPing(result);
    this.inputSequence = inputSequenceOf(result.capabilities?.terminalInputSequence);
    if (this.state === 'connected') this.setState('connected', true);
    return result;
  }
  private disposed = false;
  private readonly background: BackgroundLifecycleController;
  /** The socket is closed because the app is in the background, not because of an outage. */
  get backgroundPaused(): boolean {
    return this.background.isPaused;
  }
  private lastConnectionError: string | null = null;
  private pingSupported: boolean | null = null;
  private inputSequence: TerminalInputSequencing | null = null;
  /** How the gateway types each terminal input sequence number once, or null when it does not. */
  get terminalInputSequence(): TerminalInputSequencing | null {
    return this.inputSequence;
  }
  private generation = 0;
  private principal: SelfPrincipalSummary | null = null;
  private access: WorkspaceAccess = 'none';

  get authenticatedPrincipal(): SelfPrincipalSummary | null {
    return this.principal;
  }
  get workspaceAccess(): WorkspaceAccess {
    return this.access;
  }

  constructor(url: string, auth: GatewayAuthCredentials = {}) {
    this.url = url;
    this.auth = auth;
    this.configurePersonSession();
    this.background = new BackgroundLifecycleController({
      isHealthy: () => this.state === 'connected' && this.ws?.readyState === WebSocket.OPEN,
      isConnectedOrConnecting: () => this.state !== 'disconnected',
      onPause: () => this.pauseForBackground(),
      onResume: (wasConnected) => {
        if (wasConnected || this.state === 'disconnected') this.connect();
        this.wake();
      },
    });
  }

  get connectionState(): ConnectionState {
    return this.state;
  }
  get gatewayUrl(): string {
    return this.url;
  }
  get gatewayPingSupported(): boolean | null {
    return this.pingSupported;
  }
  get connectionGeneration(): number {
    return this.generation;
  }

  async setConnection(
    url: string,
    auth: GatewayAuthCredentials = {},
    force = false,
    reason?: ResourceConnectionReason,
  ): Promise<void> {
    const resourceReason = reason ?? (this.url !== url ? 'profile-change' : 'principal-change');
    const changed =
      force ||
      this.url !== url ||
      this.auth.token !== auth.token ||
      this.auth.password !== auth.password ||
      this.auth.sessionStorage !== auth.sessionStorage;
    this.url = url;
    this.auth = auth;
    if (!changed) return;

    const preparation = {};
    this.preparingConnection = preparation;
    this.background.cancelForProfileSwitch();
    const previousSession = this.personSession;
    this.personSession = null;
    this.generation += 1;
    this.authRequired = false;
    this.pingSupported = null;
    this.inputSequence = null;
    this.clearAuthority();
    this.recovery.reset();
    this.rejectAllPending('Gateway profile changed');
    this.closeCurrentSocket();
    this.setState('disconnected', true, resourceReason);
    try {
      if (previousSession) await previousSession.dispose();
      if (this.preparingConnection !== preparation || this.disposed) return;
      this.configurePersonSession();
    } finally {
      if (this.preparingConnection === preparation) this.preparingConnection = null;
    }
    this.connect();
  }

  setUrl(url: string): void {
    const pending = this.setConnection(url, this.auth);
    const generation = this.generation;
    pending.catch((error: unknown) => {
      if (generation !== this.generation) return;
      this.lastConnectionError = getErrorMessage(error);
      this.clearAuthority();
      this.setState('disconnected', true);
    });
  }

  connect(): void {
    if (this.disposed || this.background.isPaused || this.authRequired || this.preparingConnection)
      return;
    if (!this.url) {
      this.setState('disconnected');
      return;
    }
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    )
      return;

    this.lastConnectionError = null;
    this.setState('connecting');
    const socket = openGatewaySocket(this.url);
    const gate = new SocketOpenGate();
    const generation = this.generation;
    this.ws = socket;
    this.wsReady = { socket, gate };
    const startAuth = () => {
      if (this.ws !== socket || this.generation !== generation) return;
      this.authenticate(socket, generation).catch((error: Error) =>
        this.handleAuthFailure(socket, generation, error),
      );
    };

    socket.onopen = () => {
      gate.markOpen();
      if (this.ws === socket && !this.personSession) startAuth();
    };

    socket.onclose = (event) => {
      gate.markClosed('Connection closed');
      if (this.wsReady?.socket === socket) this.wsReady = null;
      if (this.ws !== socket || this.background.handleSocketClosedInGrace()) return;
      this.resourceCoalescer.clear();
      this.offlineBaseline?.begin('reconnect');
      if (event.code === 1008) this.clearAuthority();
      this.ws = null;
      this.personSession?.stopRefresh();
      this.invalidateTransportCapability();
      if (this.state === 'connecting' && !this.lastConnectionError) {
        this.lastConnectionError = 'Gateway connection closed before authentication completed';
      }
      this.setState('disconnected', false, this.authRequired ? this.resourceReason : 'network');
      this.rejectAllPending('Connection closed');
      this.recovery.update('disconnected');
    };

    socket.onerror = () => {};

    socket.onmessage = (ev) => {
      if (this.ws !== socket) return;
      this.recovery.heard();
      try {
        const frame: Frame = JSON.parse(ev.data);
        if (frame.type === 'res' || frame.type === 'event')
          this.offlineBaseline?.received(ev.data, frame);
        if (frame.type === 'res') {
          this.resourceCoalescer.flush();
          this.handleResponse(frame as ResponseFrame, utf8ByteLength(ev.data));
        } else if (frame.type === 'event') {
          recordDevEventTelemetry(frame.event, frame.payload, utf8ByteLength(ev.data));
          this.handleEvent(frame as EventFrame);
        }
      } catch (error) {
        this.rejectAllPending(`Malformed gateway frame: ${getErrorMessage(error)}`);
        socket.close();
      }
    };

    // Overlap person-session restore, device key load, and HTTP DPoP refresh with the WS handshake.
    if (this.personSession) startAuth();
  }

  reconnect(): void {
    if (this.disposed || this.background.isPaused) return;
    this.invalidateTransportCapability();
    this.recovery.retry();
    this.rejectAllPending('Gateway reconnect requested');
    this.closeCurrentSocket();
    this.setState('disconnected');
    this.connect();
  }

  private handleAuthFailure(socket: GatewaySocket, generation: number, error: Error): void {
    if (this.ws !== socket || this.generation !== generation) return;
    const failure = classifyAuthFailure(error);
    this.authRequired = failure.authRequired;
    if (this.authRequired) this.clearAuthority();
    this.resourceReason = failure.reason;
    this.lastConnectionError = failure.message;
    this.rejectAllPending(failure.message);
    socket.close();
  }

  private waitForSocketOpen(socket: GatewaySocket): Promise<void> | null {
    return this.wsReady?.socket === socket ? this.wsReady.gate.wait() : null;
  }

  private async authenticate(socket: GatewaySocket, generation: number): Promise<void> {
    const session = this.personSession;
    if (session) await session.restore();
    if (this.ws !== socket || this.generation !== generation) return;
    let result: GatewayAuthConnectResult;
    if (session?.session) {
      await session.accessToken(true);
      result = await session.withAccess((token) => this.acceptAccess(token));
    } else {
      const openWait = this.waitForSocketOpen(socket);
      if (openWait) await openWait;
      if (this.ws !== socket || this.generation !== generation) return;
      if (this.auth.personSessionRequired && !this.auth.explicitPersonSignIn)
        throw new PersonSessionEndedError();
      try {
        result = await this.requestRaw<GatewayAuthConnectResult>(Methods.AUTH_CONNECT, {
          clientKind: 'companion',
          token: this.auth.token,
          password: this.auth.password,
        });
      } catch (error) {
        if (!hasAuthErrorCode(error, 'AUTH_PERSON_SESSION_REQUIRED')) throw error;
        if (this.auth.explicitPersonSignIn && this.auth.token && session) {
          await session.exchange({
            credential: this.auth.token,
            deviceName: 'Mobile Companion',
            deviceKind: 'companion',
          });
          result = await session.withAccess((token) => this.acceptAccess(token));
        } else {
          await this.auth.sessionStorage?.save(null);
          delete this.auth.token;
          delete this.auth.password;
          this.auth.personSessionRequired = true;
          throw error;
        }
      }
      if (
        result.authMode !== 'none' &&
        result.principal?.subjectKind === 'person' &&
        !session?.session
      ) {
        if (!this.auth.explicitPersonSignIn) await this.auth.sessionStorage?.save(null);
        throw new PersonSessionEndedError();
      }
    }
    if (this.ws !== socket || this.generation !== generation) return;
    this.lastAuthentication = result;
    this.principal = result.principal ?? null;
    this.access = workspaceAccessFromAuth(result);
    this.pingSupported = gatewaySupportsPing(result);
    this.inputSequence = inputSequenceOf(result.capabilities?.terminalInputSequence);
    this.lastConnectionError = null;
    this.setState('connected');
    if (session?.session)
      session.startRefresh((error) => {
        if (this.personSession !== session) return;
        this.failPersonRefresh(error);
      });
  }

  private failPersonRefresh(error: unknown): void {
    this.lastConnectionError = getErrorMessage(error);
    this.authRequired = hasAuthErrorCode(error, 'AUTH_SESSION_ENDED');
    if (this.authRequired) this.clearAuthority();
    this.rejectAllPending(this.lastConnectionError);
    this.closeCurrentSocket();
    this.setState('disconnected', true, this.authRequired ? 'session-ended' : 'network');
    if (!this.authRequired) this.recovery.update('disconnected');
  }

  disconnect(): void {
    this.disposed = true;
    this.background.dispose();
    this.recovery.dispose();
    this.heartbeatSubs.clear();
    this.personSession?.stopRefresh();
    this.clearAuthority();
    this.generation += 1;
    this.rejectAllPending('Client disconnected');
    this.closeCurrentSocket();
    this.setState(
      'disconnected',
      false,
      this.resourceReason === 'sign-out' ? 'sign-out' : 'network',
    );
    this.performanceReporter.dispose();
  }

  readonly conversations = createNativeConversationTransport(this);

  async request<T = unknown>(
    method: string,
    params?: unknown,
    timeout: number | null = DEFAULT_TIMEOUT,
    options?: GatewayRequestOptions,
  ): Promise<T> {
    if (options?.signal?.aborted) throw new Error('Resource read aborted');
    options?.assertCurrent?.();
    if (this.personSession?.session && !isAuthenticationEntry(method)) {
      const person = this.personSession;
      try {
        return await person.withAccess(async (token) => {
          options?.assertCurrent?.();
          if (this.auth.token !== token) await this.acceptAccess(token);
          return this.requestRaw<T>(method, params, timeout, options);
        });
      } catch (error) {
        if (person === this.personSession && hasAuthErrorCode(error, 'AUTH_SESSION_ENDED'))
          this.failPersonRefresh(error);
        throw error;
      }
    }
    return this.requestRaw<T>(method, params, timeout, options);
  }

  requestResource<T>(
    method: ResourceReadMethod,
    params: unknown,
    signal?: AbortSignal,
    performanceClass?: PerformanceActionClass,
  ): Promise<ResourceReadResult<T>> {
    return requestResourceRead<T>(method, params, <Reply>(observed: boolean) =>
      this.request<Reply>(
        method,
        params,
        nativeCollectionReadTimeout(method, params) ??
          resourceReadTimeout(method) ??
          DEFAULT_TIMEOUT,
        {
          performanceClass,
          includeResourceState: observed,
          signal,
        },
      ),
    );
  }

  replaceResourceObservers(
    params: ResourceObserversReplaceParams,
    signal?: AbortSignal,
  ): Promise<ResourceObserversReplaceResult> {
    return this.request(Methods.RESOURCE_OBSERVERS_REPLACE, params, DEFAULT_TIMEOUT, { signal });
  }

  private async requestRaw<T = unknown>(
    method: string,
    params?: unknown,
    timeout: number | null = DEFAULT_TIMEOUT,
    options?: GatewayRequestOptions,
  ): Promise<T> {
    if (isPerformanceMethod(method))
      return this.requestRawUnmeasured<T>(method, params, timeout, options);
    try {
      return await measureClientRequest(
        this.performance,
        method,
        options?.performanceClass ?? performanceActionClass(method),
        (received) => this.requestRawUnmeasured<T>(method, params, timeout, options, received),
      );
    } finally {
      this.performanceReporter.schedule();
    }
  }

  private async requestRawUnmeasured<T = unknown>(
    method: string,
    params?: unknown,
    timeout: number | null = DEFAULT_TIMEOUT,
    options?: GatewayRequestOptions,
    received?: (bytes: number) => void,
  ): Promise<T> {
    if (options?.signal?.aborted) throw new Error('Resource read aborted');
    const generation = this.generation;
    if (!isAuthenticationEntry(method) && this.state !== 'connected') {
      await this.waitForConnected(timeout ?? DEFAULT_TIMEOUT, options?.signal);
    } else if (isAuthenticationEntry(method) && this.ws?.readyState === WebSocket.CONNECTING) {
      const openWait = this.waitForSocketOpen(this.ws);
      if (openWait) await openWait;
    }

    if (generation !== this.generation) throw new Error('Gateway identity changed before request');
    if (options?.signal?.aborted) throw new Error('Resource read aborted');
    if (!workspaceAllowsMethod(this.access, method, params))
      throw new Error('This account cannot access farm controls');

    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Not connected');
    }

    options?.assertCurrent?.();

    const id = String(++this.reqId);
    const frame: RequestFrame = {
      type: 'req',
      id,
      method,
      params,
      ...(options?.includeResourceState ? { resourceRead: { version: 1 as const } } : {}),
    };

    const result = await new Promise<T>((resolve, reject) => {
      const cleanup = () => options?.signal?.removeEventListener('abort', abort);
      const abort = () => {
        clearTimeout(timer);
        this.pending.delete(id);
        cleanup();
        reject(new Error('Resource read aborted'));
      };
      const timer =
        timeout === null
          ? undefined
          : setTimeout(() => {
              this.pending.delete(id);
              cleanup();
              reject(new Error(`Request ${method} timed out after ${timeout}ms`));
            }, timeout);

      this.pending.set(id, {
        method,
        received,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        includeResourceState: options?.includeResourceState,
        cleanup,
      });
      options?.signal?.addEventListener('abort', abort, { once: true });

      this.offlineBaseline?.sent(frame);
      this.ws!.send(JSON.stringify(frame));
      options?.onSent?.();
    });
    if (generation !== this.generation) throw new Error('Gateway identity changed during request');
    return result;
  }

  subscribe(event: string, callback: EventCallback): () => void {
    let set = this.eventSubs.get(event);
    if (!set) {
      set = new Set();
      this.eventSubs.set(event, set);
    }
    set.add(callback);

    return () => {
      set!.delete(callback);
      if (set!.size === 0) this.eventSubs.delete(event);
    };
  }

  onConnectionChange(callback: ConnectionCallback): () => void {
    this.connSubs.add(callback);
    return () => {
      this.connSubs.delete(callback);
    };
  }

  private waitForConnected(timeout: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new Error('Resource read aborted'));
    if (this.disposed) return Promise.reject(new Error('Client disconnected'));
    if (this.background.isPaused) {
      return Promise.reject(new Error('Gateway paused while app is in the background'));
    }
    if (this.state === 'connected' && this.ws?.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }

    this.connect();

    return new Promise((resolve, reject) => {
      let unsubscribe: (() => void) | null = null;
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe?.();
        signal?.removeEventListener('abort', abort);
        if (error) {
          reject(error);
          return;
        }
        resolve();
      };
      const timer = setTimeout(() => {
        const detail = this.lastConnectionError ? ` Last error: ${this.lastConnectionError}` : '';
        finish(new Error(`Gateway did not connect within ${timeout}ms.${detail}`));
      }, timeout);
      const abort = () => finish(new Error('Resource read aborted'));
      signal?.addEventListener('abort', abort, { once: true });

      unsubscribe = this.onConnectionChange((state) => {
        if (state === 'connected') finish();
        if (state === 'disconnected') {
          const terminalError = connectionWaitTerminalError(
            this.background.isPaused,
            this.lastConnectionError,
          );
          if (terminalError) finish(new Error(terminalError));
        }
      });

      if (this.state === 'connected' && this.ws?.readyState === WebSocket.OPEN) finish();
    });
  }

  private handleResponse(frame: ResponseFrame, bytes: number): void {
    const req = this.pending.get(frame.id);
    if (!req) return;
    recordDevRpcResponseTelemetry(req.method, frame, bytes);
    req.received?.(bytes);
    this.pending.delete(frame.id);
    clearTimeout(req.timer);
    req.cleanup?.();

    if (frame.ok) {
      req.resolve(
        req.includeResourceState
          ? { data: frame.payload, resourceState: frame.resourceState }
          : frame.payload,
      );
    } else {
      req.reject(Object.assign(new Error(frame.error?.message ?? 'Unknown error'), frame.error));
    }
  }

  private handleEvent(frame: EventFrame): void {
    if (frame.event === Events.RESOURCE_CHANGED) {
      if (this.state !== 'connected') return;
      this.resourceCoalescer.enqueue(frame.payload);
      return;
    }
    this.resourceCoalescer.flush();
    this.dispatchEvent(frame.event, frame.payload);
  }

  private dispatchEvent(event: string, payload: unknown): void {
    if (this.state !== 'connected' || !workspaceAllowsEvent(this.access, event)) return;
    const subs = this.eventSubs.get(event);
    if (subs) notifySubscribers(subs, payload);
  }

  private setState(
    s: ConnectionState,
    authorityChanged = false,
    reason?: ResourceConnectionReason,
  ): void {
    this.recovery.update(s);
    if (this.state === s && !authorityChanged && this.resourceReason === reason) return;
    this.resourceReason = reason;
    this.state = s;
    notifySubscribers(this.connSubs, s);
  }

  private rejectAllPending(reason: string): void {
    for (const req of this.pending.values()) {
      clearTimeout(req.timer);
      req.cleanup?.();
      req.reject(new Error(reason));
    }
    this.pending.clear();
  }

  private closeCurrentSocket(): void {
    this.resourceCoalescer.clear();
    const ready = this.wsReady;
    this.wsReady = null;
    ready?.gate.markClosed('Connection closed');
    const socket = this.ws;
    this.ws = null;
    if (!socket) return;
    socket.onopen = socket.onclose = socket.onerror = socket.onmessage = null;
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.close();
    }
  }

  private invalidateTransportCapability(): void {
    this.generation += 1;
    this.pingSupported = null;
    this.inputSequence = null;
  }

  private clearAuthority(): void {
    this.lastAuthentication = undefined;
    this.principal = null;
    this.access = 'none';
  }

  private pauseForBackground(): void {
    this.invalidateTransportCapability();
    this.recovery.reset();
    this.rejectAllPending('Gateway paused while app is in the background');
    this.closeCurrentSocket();
    this.setState('disconnected');
  }
}
