import type { NativeSessionReadResult } from '@farmslot/protocol';
import type { NativeSessionDeltaPayload, NativeSessionSubscribeResult } from '@farmslot/protocol';
// WebSocket client for Farmslot gateway — request/response + event subscription
import type {
  EventFrame,
  Frame,
  GatewayAuthConnectResult,
  GatewaySignInMethods,
  PersonDeviceSession,
  PersonSessionGrant,
  PersonSignInSecret,
  RequestFrame,
  ResourceObserversReplaceParams,
  ResourceObserversReplaceResult,
  ResponseFrame,
  SelfPrincipalSummary,
} from '@farmslot/protocol';
import {
  Events,
  exchangeSignInSecret,
  gatewayAuthenticationRefused,
  GatewayRecovery,
  gatewaySignInSubmissionRefused,
  hasAuthErrorCode,
  Methods,
  parseGatewaySignInMethods,
  parsePersonSessionToken,
  PASSWORD_TRANSPORT_INSECURE,
  passwordProtectedHost,
  PersonSessionClient,
  PersonSessionCommittedError,
  PersonSessionEndedError,
  readSignInSecret,
  signOutAccount,
  workspaceAccessFromAuth,
} from '@farmslot/protocol';
import type { NativeConversationTransport } from '@farmslot/protocol/client-cache';
import {
  requestResourceRead,
  type ResourceConnectionReason,
  type ResourceReadMethod,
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

import { navigateHash } from './utils/url-state.js';
import {
  getDesktopConnection,
  isDesktopClient,
  saveDesktopCredentials,
} from './desktop-connection.js';
import {
  createIdleRequestTimeout,
  type GatewayRequestOptions,
  GatewayRequestTimeoutError,
  normalizeGatewayRequestOptions,
} from './gateway-request-timeout.js';
import {
  clearGatewayMemoryAuth,
  filterConnectableGatewayUrls,
  GATEWAY_CANDIDATES_STORAGE_KEY,
  GATEWAY_SESSION_EXPIRY_STORAGE_KEY,
  GATEWAY_SIGNED_OUT_STORAGE_KEY,
  GATEWAY_SOURCE_STORAGE_KEY,
  GATEWAY_URL_STORAGE_KEY,
  gatewayWebSocketToHttpOrigin,
  parseHostedGatewayConnection,
  readStoredGatewayAuth,
  replaceStoredGatewayAuthForHttp,
  resolveGatewayConnectionSource,
  resolveGatewayWebSocketUrls,
  setGatewayMemoryAuth,
} from './gateway-url.js';
import {
  CommandCenterPersonSessionStorage,
  retainedImplicitPersonGatewayUrls,
  retireLegacyMultiUrlPersonSession,
} from './person-session-storage.js';

export type ConnectionState = 'connecting' | 'connected' | 'disconnected' | 'auth_required';
type EventCallback<T = unknown> = (payload: T) => void;
type ConnectionCallback = (state: ConnectionState) => void;
type BinaryCallback = (data: ArrayBuffer) => void;

interface ImportMetaWithEnv extends ImportMeta {
  env: Record<string, string | undefined>;
}

export interface GatewayAuthCredentials {
  token?: string;
  password?: string;
}

interface BrowserGatewayConnection {
  urls: string[];
  auth: GatewayAuthCredentials;
  source: 'configured' | 'hosted' | 'stored' | 'implicit';
  explicit?: boolean;
  explicitPassword?: boolean;
  stripConnectFragment?: boolean;
  code?: string;
}

interface PendingRequest {
  received?: (bytes: number) => void;
  resolve: (payload: unknown) => void;
  reject: (err: Error) => void;
  includeResourceState?: boolean;
}

export class GatewayRequestError extends Error {
  constructor(
    message: string,
    readonly code: string,
    /** The method's typed error details, such as an `FS_CONFLICT`'s current hash or run. */
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'GatewayRequestError';
  }
}

/**
 * Copy shown while the UI is waiting to reach a genuinely-down gateway (http origin, or a
 * reachable wss endpoint). Names the endpoint and teaches the escape so an install-time
 * connection race is not mistaken for a failure.
 */
export function gatewayWaitingMessage(gatewayUrl: string): string {
  return `Waiting for gateway on ${gatewayUrl} — if this persists: run \`farmslot up\`, then check ~/.farmslot/gateway.log`;
}

/**
 * Copy shown when the browser itself is blocking the local gateway as mixed content (an
 * insecure ws:// endpoint reached from an https origin). Chrome 150's per-site "Insecure
 * content = Allow" setting does NOT unblock this (verified: ws:// still closes 1006). The
 * easy escape is now a locally-trusted TLS cert so the gateway serves wss:// (`farmslot certs
 * setup`); serving the UI from a local http origin remains a fallback.
 */
export function gatewayInsecureBlockedMessage(): string {
  return [
    "This page can't reach a local ws:// gateway (browser policy). One-time fix: run `farmslot certs setup` (installs a local TLS cert), then `farmslot up`, then reload this page — the gateway will be reachable over wss://. (mkcert required: `brew install mkcert`.)",
    'Fallback: serve the UI from a local http origin instead (build the ui, serve dist over http) with the same #connect payload.',
  ].join('\n');
}

/**
 * Pick the disconnected-state copy: the mixed-content explanation when the browser is blocking
 * every candidate, otherwise the "gateway is genuinely down" teaching. These are different
 * states with different fixes.
 */
export function gatewayStatusMessage(client: {
  gatewayUrl: string;
  insecureContentBlocked: boolean;
}): string {
  return client.insecureContentBlocked
    ? gatewayInsecureBlockedMessage()
    : gatewayWaitingMessage(client.gatewayUrl);
}

/**
 * Whether the active Command Center page origin itself is protected against active/passive
 * tampering before accepting a person password: Electron desktop, HTTPS, or loopback HTTP
 * (and never when the browser marks `window.isSecureContext === false`).
 */
export function isPasswordProtectedBrowserOrigin(
  loc: Pick<Location, 'protocol' | 'hostname'> | undefined = typeof location !== 'undefined'
    ? location
    : undefined,
  secureContext: boolean | undefined = (globalThis as { isSecureContext?: boolean })
    .isSecureContext,
): boolean {
  if (isDesktopClient()) return true;
  if (secureContext === false) return false;
  if (!loc) return false;
  const protocol = loc.protocol.toLowerCase();
  if (protocol === 'https:') return true;
  if (protocol === 'http:') return passwordProtectedHost(loc.hostname);
  return false;
}

const DEFAULT_TIMEOUT = 15_000;
const HTTP_AUTH_COOKIE = 'farmslot_gateway_credential';
const HTTP_PASSWORD_COOKIE = 'farmslot_gateway_password';

function resolveBrowserGatewayConnection(): BrowserGatewayConnection {
  if (isDesktopClient()) {
    const connection = getDesktopConnection();
    if (!connection) throw new Error('Desktop connection has not been initialized.');
    return {
      urls: [connection.url],
      auth: { token: connection.token, password: connection.password },
      source: 'configured',
      explicit: connection.pending === true,
      explicitPassword: connection.pending === true && Boolean(connection.password),
    };
  }
  const env = (import.meta as ImportMetaWithEnv).env ?? {};
  const storedAuth = readStoredGatewayAuth();
  const hosted = parseHostedGatewayConnection(location.hash);
  const rawHash = location.hash.slice(1);
  const hashSplit = rawHash.indexOf('?');
  const hasConnectFragment = new URLSearchParams(
    hashSplit < 0 ? rawHash : rawHash.slice(hashSplit + 1),
  ).has('connect');
  const signedOut = localStorage.getItem(GATEWAY_SIGNED_OUT_STORAGE_KEY) === 'true';
  // Keep hosted-link credential provenance strictly separate from legacy browser storage,
  // and never accept person passwords from hosted connect links (prompt on the selected gateway).
  const hasHostedCredential = Boolean(hosted.code || hosted.token);
  const token = signedOut ? undefined : hasHostedCredential ? hosted.token : storedAuth.token;
  const password = signedOut || hasHostedCredential ? undefined : storedAuth.password;
  const storedCandidates = localStorage.getItem(GATEWAY_CANDIDATES_STORAGE_KEY);
  const storedGatewayUrl = localStorage.getItem(GATEWAY_URL_STORAGE_KEY);
  const storedSource = localStorage.getItem(GATEWAY_SOURCE_STORAGE_KEY);
  const devGatewayPort = env.DEV ? env.VITE_FARMSLOT_DEV_GATEWAY_PORT : undefined;
  let urls = resolveGatewayWebSocketUrls(
    env.VITE_FARMSLOT_GATEWAY_URL,
    location,
    storedCandidates,
    storedGatewayUrl,
    devGatewayPort,
  );
  let source = resolveGatewayConnectionSource(
    env.VITE_FARMSLOT_GATEWAY_URL,
    location,
    storedCandidates,
    storedGatewayUrl,
    storedSource,
    devGatewayPort,
  );
  if (source === 'implicit' && devGatewayPort && !hosted.code && !hosted.token) {
    // The pre-LAN dev UI used its own /ws proxy. Keep that saved login at its
    // original endpoint rather than sending its refresh credential to a new URL.
    const previous = resolveGatewayWebSocketUrls(undefined, location);
    const retained = retainedImplicitPersonGatewayUrls(urls, previous, Boolean(token || password));
    if (retained !== urls) {
      urls = retained;
      source = 'stored';
    }
  }
  return {
    urls,
    source,
    explicit: hasHostedCredential,
    explicitPassword: false,
    stripConnectFragment: hasConnectFragment,
    code: hosted.code,
    auth: {
      ...(token ? { token } : {}),
      ...(password ? { password } : {}),
    },
  };
}

/**
 * Sync the browser HTTP auth cookie for same-origin non-person (`service`/`node`) tokens only.
 * Plaintext passwords are never written to `document.cookie`, and person sessions (`fsa_*`)
 * authenticate HTTP and media requests via `Authorization` headers and short-lived signed grants.
 * When a non-person token is synced on the same HTTP origin, the cookie is strictly session-scoped
 * (no `Max-Age` persistence) with `SameSite=Strict` and `Secure` over HTTPS.
 */
export function syncBrowserHttpAuthCookie(auth: GatewayAuthCredentials, gatewayUrl: string): void {
  if (isDesktopClient()) return;
  const token = auth.token?.trim();
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  const clearCookies = (): void => {
    for (const name of [HTTP_AUTH_COOKIE, HTTP_PASSWORD_COOKIE]) {
      document.cookie = `${name}=; Path=/; SameSite=Strict; Max-Age=0${secure}`;
    }
  };
  if (!token || parsePersonSessionToken(token, 'fsa')) {
    clearCookies();
    return;
  }
  try {
    if (gatewayWebSocketToHttpOrigin(gatewayUrl) !== location.origin) {
      clearCookies();
      return;
    }
  } catch {
    // Unparseable gateway URL cannot match location.origin; clear any stale cookies.
    clearCookies();
    return;
  }
  clearCookies();
  document.cookie = `${HTTP_AUTH_COOKIE}=${encodeURIComponent(
    token,
  )}; Path=/; SameSite=Strict${secure}`;
}

function revokeUncommittedBrowserGrant(url: string, grant: PersonSessionGrant): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let settled = false;
    let stage: 'connect' | 'revoke' = 'connect';
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* already closed */
      }
      fn();
    };
    const timer = setTimeout(
      () => settle(() => reject(new Error('Timed out revoking uncommitted browser session.'))),
      5_000,
    );
    ws.addEventListener('open', () => {
      ws.send(
        JSON.stringify({
          type: 'req',
          id: 'revoke-connect',
          method: Methods.AUTH_CONNECT,
          params: { clientKind: 'ui', token: grant.accessToken },
        }),
      );
    });
    ws.addEventListener('message', (event) => {
      let frame: Frame;
      try {
        frame = JSON.parse(String(event.data)) as Frame;
      } catch {
        return;
      }
      if (frame.type !== 'res') return;
      const response = frame as ResponseFrame;
      if (stage === 'connect' && response.id === 'revoke-connect') {
        if (!response.ok) {
          settle(() =>
            reject(new Error(response.error?.message ?? 'Failed to authenticate revoke socket.')),
          );
          return;
        }
        stage = 'revoke';
        ws.send(
          JSON.stringify({
            type: 'req',
            id: 'revoke-session',
            method: Methods.AUTH_SESSION_REVOKE,
            params: { sessionId: grant.session.id },
          }),
        );
      } else if (stage === 'revoke' && response.id === 'revoke-session') {
        if (!response.ok) {
          settle(() =>
            reject(new Error(response.error?.message ?? 'Gateway refused session revocation.')),
          );
          return;
        }
        settle(resolve);
      }
    });
    ws.addEventListener('close', () =>
      settle(() => reject(new Error('Cleanup socket closed before revoking browser session.'))),
    );
    ws.addEventListener('error', () =>
      settle(() => reject(new Error('Cleanup socket failed while revoking browser session.'))),
    );
  });
}

export class GatewayClient {
  readonly performance = new PerformanceRecorder('command-center');
  private readonly performanceReporter = new PerformanceReporter(
    this.performance,
    () =>
      this.lastAuthentication?.capabilities.performanceDiagnostics === 1 &&
      this.ws?.readyState === WebSocket.OPEN,
    (report) => this.request(Methods.GATEWAY_PERFORMANCE_REPORT, report),
  );

  private resourceReason?: ResourceConnectionReason;
  private resourceSocketId = 0;
  get resourceConnectionId(): number {
    return this.resourceSocketId;
  }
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
  private ws: WebSocket | null = null;
  private wsAbort: AbortController | null = null;
  private state: ConnectionState = 'disconnected';
  private epoch = 0;
  private principal: SelfPrincipalSummary | null = null;
  /** Moves on every explicit sign-in or sign-out, never on a token refresh or reconnect. */
  private credentialRevision = 0;
  private adminRole = false;
  private access: 'farm' | 'native' | 'none' = 'none';
  private reqId = 0;
  private pending = new Map<string, PendingRequest>();
  private eventSubs = new Map<string, Set<EventCallback>>();
  private connSubs = new Set<ConnectionCallback>();
  private binarySubs = new Set<BinaryCallback>();
  private readonly recovery = new GatewayRecovery({
    enabled: () => this.recoveryEnabled,
    connect: () => this.connect(),
    retire: () => {
      this.rejectAllPending('Gateway is unreachable');
      this.teardownSocket();
      this.setState('disconnected');
      this.advanceGatewayCandidate();
    },
    canProbe: () => this.lastAuthentication?.capabilities.gatewayPing === true,
    ping: () => this.rawRequest(Methods.GATEWAY_PING, {}, 5000),
  });
  private stopRecoveryEvents?: () => void;
  get recoveryEnabled(): boolean {
    return (
      !this.disposed &&
      !this.authBlocked &&
      !this.insecureBlocked &&
      this.activeExplicitSignInTargetUrl === null &&
      Boolean(this.url)
    );
  }
  wake(): void {
    this.recovery.wake();
  }
  private urls: string[];
  private urlIndex = 0;
  private url: string;
  private auth: GatewayAuthCredentials;
  private source: BrowserGatewayConnection['source'];
  private disposed = false;
  private personUrl: string;
  private personStorage: CommandCenterPersonSessionStorage;
  private person: PersonSessionClient;
  private explicitSignIn: boolean;
  private rememberMe?: boolean;
  private pairingCode?: string;
  /** A typed password or code, bound to the URL it was submitted for, held in memory for one exchange and never stored. */
  private pendingSignIn?: { reading: PersonSignInSecret; targetUrl: string };
  /**
   * Locks failover and automatic reconnect to the explicit sign-in target URL after the one-use
   * secret is consumed, until verification commits or the attempt (including grant cleanup) settles.
   */
  private activeExplicitSignInTargetUrl: string | null = null;
  private signInHint: GatewaySignInMethods | null = null;
  private authBlocked = false;
  private lastAuthPresentedProof = false;

  get personSession(): PersonDeviceSession | null {
    return this.person.session;
  }

  private createPersonClient(): PersonSessionClient {
    const boundUrl = this.url;
    const storage = this.personStorage;
    return new PersonSessionClient({
      storage,
      request: (method, params) => {
        if (this.url !== boundUrl || storage !== this.personStorage) {
          return Promise.reject(
            new GatewayRequestError(
              'Gateway endpoint changed during device session request.',
              'AUTH_REQUIRED',
            ),
          );
        }
        return this.rawRequest(method, params);
      },
      onAccess: async (grant) => {
        const socket = this.ws;
        const targetUrl = this.url;
        const uncommitted = storage.hasPending();
        let verifiedOnSocket = false;
        let committed = false;
        try {
          if (targetUrl !== boundUrl || storage !== this.personStorage) {
            throw new Error('Gateway endpoint changed during sign-in.');
          }
          const result = await this.rawRequest<GatewayAuthConnectResult>(Methods.AUTH_CONNECT, {
            clientKind: 'ui',
            token: grant.accessToken,
          });
          if (!socket || socket !== this.ws || storage !== this.personStorage || this.disposed)
            throw new Error('Gateway connection changed during sign-in.');
          if (
            result.principal?.subjectKind !== 'person' ||
            result.principal.id !== grant.session.principalId
          )
            throw new GatewayRequestError(
              'The gateway did not verify this person sign-in.',
              'AUTH_FAILED',
            );
          verifiedOnSocket = true;
          await storage.commit();
          committed = true;
          // Bind reconnects to the verified endpoint that issued this device session so
          // candidate rotation can never send its refresh token to an unverified URL.
          if (this.urls.length > 1 || this.urls[0] !== targetUrl) {
            this.urls = [targetUrl];
            this.urlIndex = 0;
            this.url = targetUrl;
            this.persistConnection();
          }
          if (
            socket !== this.ws ||
            socket.readyState !== WebSocket.OPEN ||
            storage !== this.personStorage ||
            this.disposed
          )
            throw new PersonSessionCommittedError('Gateway connection changed during sign-in.');
          replaceStoredGatewayAuthForHttp({});
          this.auth = { token: grant.accessToken };
          setGatewayMemoryAuth(this.auth, this.url, this.person);
          syncBrowserHttpAuthCookie({}, this.url);
          this.acceptAuthentication(result);
        } catch (error) {
          storage.discardPending();
          if (uncommitted && !committed && !this.disposed) {
            try {
              if (
                verifiedOnSocket &&
                socket &&
                socket === this.ws &&
                socket.readyState === WebSocket.OPEN
              ) {
                await this.rawRequest(Methods.AUTH_SESSION_REVOKE, {
                  sessionId: grant.session.id,
                });
              } else {
                await revokeUncommittedBrowserGrant(targetUrl, grant);
              }
            } catch (revokeError) {
              const reason = error instanceof Error ? error.message : String(error);
              throw new AggregateError(
                [error, revokeError],
                `${reason} The uncommitted device session could not be revoked: ${
                  revokeError instanceof Error ? revokeError.message : String(revokeError)
                }`,
              );
            }
          }
          throw error;
        }
      },
    });
  }

  private insecureBlocked = false;
  private lastAuthError: GatewayRequestError | null = null;

  constructor(url?: string, auth?: GatewayAuthCredentials) {
    const resolved = resolveBrowserGatewayConnection();
    const candidates = url ? [url] : resolved.urls;
    const { connectable, blocked } = filterConnectableGatewayUrls(candidates, location);
    for (const blockedUrl of blocked) {
      console.info(
        `[gateway] skipping ${blockedUrl}: insecure WebSocket blocked from HTTPS origin`,
      );
    }
    // Every candidate is an insecure ws:// the browser refuses from this https origin: there
    // is nothing to reach until the user unblocks the site or opens the CC from a local origin.
    this.insecureBlocked = connectable.length === 0 && blocked.length > 0;
    // Keep the original candidates for display (gatewayUrl) even when all are blocked.
    this.urls = connectable.length > 0 ? connectable : candidates;
    this.url = this.urls[0];
    const initialAuth = auth ?? resolved.auth;
    this.source = url ? 'configured' : resolved.source;
    this.explicitSignIn = Boolean(auth) || resolved.explicit === true;
    const explicitPassword = auth ? Boolean(auth.password) : resolved.explicitPassword === true;
    const initialPassword =
      explicitPassword && !initialAuth.token ? initialAuth.password : undefined;
    this.auth = initialAuth.token ? { token: initialAuth.token } : {};
    if (initialPassword) {
      const reading = readSignInSecret(initialPassword);
      if ('credential' in reading) {
        this.auth = { token: reading.credential };
      } else {
        this.pendingSignIn = { reading, targetUrl: this.url };
      }
    }
    this.pairingCode = resolved.code;
    if (this.pairingCode) localStorage.removeItem(GATEWAY_SIGNED_OUT_STORAGE_KEY);
    this.personUrl = this.url;
    this.personStorage = new CommandCenterPersonSessionStorage([this.url]);
    const retiredLegacyMultiUrl = retireLegacyMultiUrlPersonSession(this.urls);
    this.person = this.createPersonClient();
    // Desktop settings return a newly saved credential after sign-out.
    if (isDesktopClient() && (this.auth.token || this.pendingSignIn)) {
      localStorage.removeItem(GATEWAY_SIGNED_OUT_STORAGE_KEY);
    }
    if (localStorage.getItem(GATEWAY_SIGNED_OUT_STORAGE_KEY) === 'true') {
      this.authBlocked = true;
      this.state = 'auth_required';
    } else if (
      retiredLegacyMultiUrl === 'cleared-session' &&
      !this.personStorage.required &&
      !this.explicitSignIn &&
      !this.pairingCode &&
      !this.pendingSignIn &&
      !this.auth.token
    ) {
      this.lastAuthError = new GatewayRequestError(
        'Your previous multi-endpoint device sign-in could not be matched to a single gateway URL and was cleared. Sign in again.',
        'AUTH_SESSION_ENDED',
      );
      this.authBlocked = true;
      this.resourceReason = 'session-ended';
      this.state = 'auth_required';
    }
    this.persistConnection();
    const focusTarget = window;
    const visibilityTarget = document;
    const wake = () => this.wake();
    const visible = () => {
      if (visibilityTarget.visibilityState === 'visible') this.wake();
    };
    const network =
      typeof navigator !== 'undefined' ? Reflect.get(navigator, 'connection') : undefined;
    focusTarget.addEventListener('focus', wake);
    focusTarget.addEventListener('online', wake);
    focusTarget.addEventListener('offline', wake);
    visibilityTarget.addEventListener('visibilitychange', visible);
    if (network instanceof EventTarget) network.addEventListener('change', wake);
    this.stopRecoveryEvents = () => {
      focusTarget.removeEventListener('focus', wake);
      focusTarget.removeEventListener('online', wake);
      focusTarget.removeEventListener('offline', wake);
      visibilityTarget.removeEventListener('visibilitychange', visible);
      if (network instanceof EventTarget) network.removeEventListener('change', wake);
    };
    if ((resolved.explicit || resolved.stripConnectFragment) && typeof history !== 'undefined') {
      const raw = location.hash.slice(1);
      const split = raw.indexOf('?');
      const route = split < 0 ? '' : raw.slice(0, split);
      const query = new URLSearchParams(split < 0 ? raw : raw.slice(split + 1));
      if (query.has('connect')) {
        query.delete('connect');
        navigateHash(`#${route}${query.size ? `?${query}` : ''}`, 'replace');
      }
    }
    setGatewayMemoryAuth({}, this.url);
    syncBrowserHttpAuthCookie({}, this.url);
  }

  get connectionState(): ConnectionState {
    return this.state;
  }

  get authenticatedPrincipalId(): string | null {
    return this.authenticatedPrincipal?.id ?? null;
  }

  get authenticatedPrincipal(): SelfPrincipalSummary | null {
    return this.state === 'connected' ? this.principal : null;
  }

  get isGlobalAdmin(): boolean {
    return this.state === 'connected' && this.adminRole;
  }

  get credentialGeneration(): number {
    return this.credentialRevision;
  }

  get workspaceAccess(): 'farm' | 'native' | 'none' {
    return this.state === 'connected' ? this.access : 'none';
  }

  get connectionEpoch(): number {
    return this.epoch;
  }

  get authError(): GatewayRequestError | null {
    return this.lastAuthError;
  }

  get gatewayUrl(): string {
    return this.url;
  }

  /**
   * True when the only gateway candidates are insecure ws:// endpoints the browser refuses
   * from this https origin (mixed content). This is a dead end until the user unblocks the
   * site or opens the CC from a local origin — not a transient "gateway is down" state.
   */
  get insecureContentBlocked(): boolean {
    return this.insecureBlocked;
  }

  /** What the gateway accepts, from its last unauthenticated refusal; null before one. */
  get signInMethods(): GatewaySignInMethods | null {
    return this.signInHint;
  }

  /**
   * The one sign-in field. A token keeps the saved-credential path; a password or pairing code is
   * exchanged once for a device session, and only that session is saved.
   */
  async signIn(secret: string, principalId?: string, rememberMe?: boolean): Promise<void> {
    const reading = readSignInSecret(secret, principalId);
    if ('credential' in reading) {
      await this.setAuthCredentials({ token: reading.credential }, rememberMe);
      return;
    }
    await this.setAuthCredentials({}, rememberMe);
    this.pendingSignIn = { reading, targetUrl: this.url };
  }

  get authCredentialKind(): 'token' | 'password' | 'none' {
    if (this.auth.token) return 'token';
    if (this.auth.password) return 'password';
    return 'none';
  }

  /** True when the last auth attempt presented any credential, pairing code, password, or device session. */
  get presentedSignInProof(): boolean {
    return this.authCredentialKind !== 'none' || this.lastAuthPresentedProof;
  }

  async setAuthCredentials(auth: GatewayAuthCredentials, rememberMe?: boolean): Promise<void> {
    await this.person.restore();
    if (this.person.session && (await this.personStorage.load()) !== null)
      throw new Error('Sign out this device before switching accounts.');
    await saveDesktopCredentials(auth, rememberMe, true);
    await this.person.dispose();
    retireLegacyMultiUrlPersonSession(this.urls);
    this.personUrl = this.url;
    this.personStorage = new CommandCenterPersonSessionStorage([this.url]);
    this.person = this.createPersonClient();
    this.rememberMe = rememberMe;
    this.auth = auth;
    this.credentialRevision += 1;
    setGatewayMemoryAuth({}, this.url);
    syncBrowserHttpAuthCookie({}, this.url);
    this.explicitSignIn = true;
    this.pairingCode = undefined;
    this.pendingSignIn = undefined;
    this.activeExplicitSignInTargetUrl = null;
    this.lastAuthPresentedProof = false;
    localStorage.removeItem(GATEWAY_SIGNED_OUT_STORAGE_KEY);
    this.authBlocked = false;
    this.lastAuthError = null;
    this.rejectAllPending('Gateway credentials changed');
    this.teardownSocket();
    this.setState('disconnected', 'principal-change');
  }

  async signedInDevices(): Promise<PersonDeviceSession[]> {
    return this.person.list();
  }

  async revokeDevice(sessionId: string): Promise<void> {
    const current = this.person.session?.id === sessionId;
    await this.person.revoke(sessionId);
    if (current) await this.signOut();
  }

  async signOut(): Promise<void> {
    await this.person.signOut();
    await signOutAccount({
      forgetLogin: async () => {
        await saveDesktopCredentials({});
        localStorage.removeItem(GATEWAY_SESSION_EXPIRY_STORAGE_KEY);
        replaceStoredGatewayAuthForHttp({});
        localStorage.setItem(GATEWAY_SIGNED_OUT_STORAGE_KEY, 'true');
      },
      closeSession: () => {
        this.person.stopRefresh();
        this.auth = {};
        this.pendingSignIn = undefined;
        this.activeExplicitSignInTargetUrl = null;
        this.pairingCode = undefined;
        this.lastAuthPresentedProof = false;
        this.credentialRevision += 1;
        clearGatewayMemoryAuth();
        syncBrowserHttpAuthCookie({}, this.url);
        this.authBlocked = true;
        this.lastAuthError = null;
        this.epoch += 1;
        this.principal = null;
        this.lastAuthentication = undefined;
        this.adminRole = false;
        this.access = 'none';
        this.recovery.reset();
        this.rejectAllPending('Signed out');
        this.teardownSocket();
        this.setState('auth_required', 'sign-out');
      },
    });
  }

  connect(): void {
    if (this.disposed) return;
    if (this.authBlocked) {
      this.setState('auth_required', this.resourceReason);
      return;
    }
    // No reachable candidate from this https origin — don't open a doomed socket or spin a
    // retry loop; stay disconnected so the UI can surface the mixed-content explanation.
    if (this.insecureBlocked) {
      this.setState('disconnected');
      return;
    }
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    )
      return;

    // Drop any stale socket and its listeners before opening a new one, so reconnect
    // attempts never accumulate handlers or fire callbacks from an already-dead socket.
    this.teardownSocket();

    this.authBlocked = false;
    this.resourceSocketId++;
    this.setState('connecting');

    const ws = new WebSocket(this.url);
    const abort = new AbortController();
    const listenerOptions = { signal: abort.signal };
    this.ws = ws;
    this.wsAbort = abort;
    ws.binaryType = 'arraybuffer';

    ws.addEventListener(
      'open',
      () => {
        const explicitSubmission = this.explicitSignIn;
        const submittedPendingSignIn = Boolean(this.pendingSignIn);
        this.authenticate(ws).catch((err: Error) => {
          if (this.ws !== ws || this.disposed || this.authBlocked) return;
          if (err instanceof PersonSessionCommittedError) {
            // The device session already verified and committed; if the socket closed while
            // commit waited (e.g. Desktop Keychain write), release the sign-in lock and
            // reconnect with the saved session instead of leaving a closed socket connected
            // or prompting for the password again.
            this.activeExplicitSignInTargetUrl = null;
            this.explicitSignIn = false;
            this.pendingSignIn = undefined;
            this.pairingCode = undefined;
            this.teardownSocket();
            this.setState('disconnected');
            this.connect();
            return;
          }
          if (
            !submittedPendingSignIn &&
            !(err instanceof GatewayRequestError) &&
            !(err instanceof PersonSessionEndedError) &&
            ws.readyState !== WebSocket.OPEN
          ) {
            // Deploys can close the socket while auth.connect is pending. Retry with the saved login.
            ws.close();
            return;
          }
          const authError =
            err instanceof GatewayRequestError
              ? err
              : submittedPendingSignIn && ws.readyState !== WebSocket.OPEN
                ? new GatewayRequestError(
                    'Sign-in did not complete before the connection closed. Submit your credentials again.',
                    'AUTH_REQUIRED',
                  )
                : new GatewayRequestError(
                    err.message,
                    // A client-side refusal, such as an unprotected password transport, keeps its code.
                    'code' in err && typeof err.code === 'string' ? err.code : 'AUTH_FAILED',
                  );
          const refused =
            submittedPendingSignIn ||
            gatewayAuthenticationRefused(err) ||
            (explicitSubmission &&
              (gatewaySignInSubmissionRefused(err) ||
                (err instanceof GatewayRequestError &&
                  err.code !== 'TIMEOUT' &&
                  err.code !== 'INTERNAL_ERROR')));
          if (!refused) {
            this.activeExplicitSignInTargetUrl = null;
            this.rejectAllPending(`Gateway authentication did not complete: ${authError.message}`);
            this.teardownSocket();
            this.setState('disconnected');
            this.advanceGatewayCandidate();
            return;
          }
          this.pendingSignIn = undefined;
          this.activeExplicitSignInTargetUrl = null;
          this.pairingCode = undefined;
          this.authBlocked = true;
          this.recovery.reset();
          this.lastAuthError = authError;
          this.signInHint = parseGatewaySignInMethods(authError.details) ?? this.signInHint;
          const reason: ResourceConnectionReason = hasAuthErrorCode(authError, 'AUTH_SESSION_ENDED')
            ? 'session-ended'
            : this.auth.token && hasAuthErrorCode(authError, 'AUTH_FAILED')
              ? 'credential-refused'
              : 'network';
          if (reason !== 'network') {
            this.lastAuthentication = undefined;
            this.principal = null;
            this.access = 'none';
          }
          this.rejectAllPending(`Authentication failed: ${authError.message}`);
          this.setState('auth_required', reason);
          this.ws?.close();
        });
      },
      listenerOptions,
    );

    ws.addEventListener(
      'close',
      () => {
        // Ignore a late close from a socket we have already replaced.
        if (this.ws !== ws) return;
        this.rejectAllPending('Connection closed');
        if (this.authBlocked) {
          this.setState('auth_required', this.resourceReason);
          return;
        }
        // Keep failover and automatic reconnect paused while an explicit sign-in exchange
        // (including async grant cleanup) is still settling on the target gateway.
        if (this.activeExplicitSignInTargetUrl !== null) {
          this.setState('disconnected');
          return;
        }
        this.setState('disconnected');
        this.advanceGatewayCandidate();
        this.scheduleReconnect();
      },
      listenerOptions,
    );

    // onclose fires after onerror; the error listener only exists to keep the socket quiet.
    ws.addEventListener('error', () => {}, listenerOptions);

    ws.addEventListener(
      'message',
      (ev) => {
        // Binary frames (stream feed)
        if (ev.data instanceof ArrayBuffer) {
          for (const cb of this.binarySubs) {
            try {
              cb(ev.data);
            } catch {
              /* subscriber error */
            }
          }
          return;
        }
        try {
          const frame: Frame = JSON.parse(ev.data as string);
          if (frame.type === 'res') {
            this.handleResponse(frame as ResponseFrame, utf8ByteLength(ev.data as string));
          } else if (frame.type === 'event') {
            this.handleEvent(frame as EventFrame);
          }
        } catch {
          // Ignore malformed frames
        }
      },
      listenerOptions,
    );
  }

  private teardownSocket(): void {
    if (this.wsAbort) {
      this.wsAbort.abort();
      this.wsAbort = null;
    }
    if (this.ws) {
      const stale = this.ws;
      this.ws = null;
      try {
        stale.close();
      } catch {
        /* already closing or closed */
      }
    }
  }

  private async runStagedExchange<T>(operation: () => Promise<T>): Promise<T> {
    const storage = this.personStorage;
    storage.beginValidation();
    try {
      return await operation();
    } catch (error) {
      storage.discardPending();
      throw error;
    }
  }

  private async authenticate(socket: WebSocket): Promise<void> {
    this.lastAuthPresentedProof = false;
    if (this.personUrl !== this.url) {
      await this.person.dispose();
      if (this.ws !== socket || this.disposed) return;
      if (this.auth.token && parsePersonSessionToken(this.auth.token, 'fsa')) {
        this.auth = {};
      }
      clearGatewayMemoryAuth();
      this.personUrl = this.url;
      this.personStorage = new CommandCenterPersonSessionStorage([this.url]);
      this.person = this.createPersonClient();
    }
    // Check explicit pending submission target BEFORE restoring any saved session on this endpoint:
    // if failover moved to a fallback candidate that happens to hold a saved session for another
    // account/gateway, fail the explicit sign-in rather than silently connecting to that fallback.
    const expectedSignInTargetUrl =
      this.pendingSignIn?.targetUrl ?? this.activeExplicitSignInTargetUrl;
    if (expectedSignInTargetUrl && this.url !== expectedSignInTargetUrl) {
      this.lastAuthPresentedProof = true;
      this.pendingSignIn = undefined;
      this.activeExplicitSignInTargetUrl = null;
      throw new GatewayRequestError(
        'Gateway endpoint changed during sign-in. Submit your credentials again.',
        'AUTH_REQUIRED',
      );
    }
    await this.person.restore();
    if (this.ws !== socket || this.disposed) return;
    if (this.person.session) {
      this.lastAuthPresentedProof = true;
      await this.person.accessToken(true);
      this.person.startRefresh((error) => this.failPersonRefresh(error));
      return;
    }
    if (this.pairingCode) {
      this.lastAuthPresentedProof = true;
      await this.runStagedExchange(() =>
        this.person.exchange({
          code: this.pairingCode!,
          deviceName: 'Command Center browser',
          deviceKind: 'command-center',
        }),
      );
      this.pairingCode = undefined;
      this.explicitSignIn = false;
      this.person.startRefresh((error) => this.failPersonRefresh(error));
      return;
    }
    if (this.pendingSignIn) {
      this.lastAuthPresentedProof = true;
      // Consume immediately before sending so a mid-exchange disconnect or timeout never replays
      // the typed password or one-time pairing code automatically on reconnect, while keeping
      // failover locked to targetUrl until verification commits or cleanup settles.
      const { reading, targetUrl } = this.pendingSignIn;
      this.pendingSignIn = undefined;
      this.activeExplicitSignInTargetUrl = targetUrl;
      if (this.url !== targetUrl) {
        throw new GatewayRequestError(
          'Gateway endpoint changed during sign-in. Submit your credentials again.',
          'AUTH_REQUIRED',
        );
      }
      if ('password' in reading && !isPasswordProtectedBrowserOrigin()) {
        throw new GatewayRequestError(
          'Open Command Center over HTTPS or localhost before signing in with a password.',
          PASSWORD_TRANSPORT_INSECURE,
        );
      }
      const device = {
        deviceName: isDesktopClient() ? 'Command Center desktop' : 'Command Center browser',
        deviceKind: 'command-center' as const,
      };
      await this.runStagedExchange(() =>
        exchangeSignInSecret(
          reading,
          (secret) => this.person.exchange({ ...secret, ...device }),
          this.url,
        ),
      );
      this.explicitSignIn = false;
      this.person.startRefresh((error) => this.failPersonRefresh(error));
      return;
    }
    if (this.personStorage.required && !this.explicitSignIn) throw new PersonSessionEndedError();
    if (this.auth.token) this.lastAuthPresentedProof = true;
    let result: GatewayAuthConnectResult;
    try {
      result = await this.rawRequest<GatewayAuthConnectResult>(Methods.AUTH_CONNECT, {
        clientKind: 'ui',
        ...(this.auth.token ? { token: this.auth.token } : {}),
      });
    } catch (error) {
      if (!hasAuthErrorCode(error, 'AUTH_PERSON_SESSION_REQUIRED')) throw error;
      if (!this.explicitSignIn) {
        await saveDesktopCredentials({});
        replaceStoredGatewayAuthForHttp({});
        throw new GatewayRequestError(
          'Sign in again to create a device session.',
          'AUTH_PERSON_SESSION_REQUIRED',
        );
      }
      if (!this.auth.token || this.auth.password)
        throw new GatewayRequestError(
          'Use a person credential or pairing code to sign in.',
          'AUTH_PERSON_SESSION_REQUIRED',
        );
      await this.runStagedExchange(() =>
        this.person.exchange({
          credential: this.auth.token!,
          deviceName: isDesktopClient() ? 'Command Center desktop' : 'Command Center browser',
          deviceKind: 'command-center',
        }),
      );
      this.explicitSignIn = false;
      this.person.startRefresh((error) => this.failPersonRefresh(error));
      return;
    }
    if (!result.ok) throw new GatewayRequestError('Gateway authentication failed', 'AUTH_FAILED');
    if (this.ws !== socket || this.disposed) return;
    if (result.authMode !== 'none' && result.principal?.subjectKind === 'person')
      throw new GatewayRequestError(
        'Sign in with a person credential or pairing code, not an access token.',
        'AUTH_PERSON_SESSION_REQUIRED',
      );
    if (this.auth.token) {
      if (result.principal?.subjectKind !== 'service' && result.principal?.subjectKind !== 'node')
        throw new GatewayRequestError(
          'Update the gateway to verify this credential before saving it.',
          'AUTH_FAILED',
        );
      await saveDesktopCredentials(this.auth, this.rememberMe);
      replaceStoredGatewayAuthForHttp(this.auth);
      setGatewayMemoryAuth(this.auth, this.url);
      syncBrowserHttpAuthCookie(this.auth, this.url);
    } else if (isDesktopClient() && getDesktopConnection()?.pending && result.authMode === 'none') {
      await saveDesktopCredentials({}, this.rememberMe);
    }
    if (this.ws !== socket || this.disposed) return;
    this.explicitSignIn = false;
    this.acceptAuthentication(result);
  }

  private failPersonRefresh(error: unknown): void {
    this.lastAuthError = new GatewayRequestError(
      error instanceof Error ? error.message : 'Device sign-in refresh failed.',
      hasAuthErrorCode(error, 'AUTH_SESSION_ENDED') ? 'AUTH_SESSION_ENDED' : 'AUTH_REFRESH_FAILED',
    );
    clearGatewayMemoryAuth();
    if (hasAuthErrorCode(error, 'AUTH_SESSION_ENDED')) {
      this.authBlocked = true;
      this.lastAuthentication = undefined;
      this.principal = null;
      this.access = 'none';
    }
    this.rejectAllPending(this.lastAuthError.message);
    this.teardownSocket();
    this.setState(
      this.authBlocked ? 'auth_required' : 'disconnected',
      this.authBlocked ? 'session-ended' : 'network',
    );
    if (!this.authBlocked) this.scheduleReconnect();
  }

  private acceptAuthentication(result: GatewayAuthConnectResult): void {
    this.lastAuthentication = result;
    this.principal = result.principal ?? null;
    this.adminRole =
      result.principal?.roles.some(
        ({ role, scope }) => role === 'admin' && scope.kind === 'global',
      ) ?? false;
    this.access = workspaceAccessFromAuth(result);
    this.epoch += 1;
    this.lastAuthError = null;
    this.lastAuthPresentedProof = false;
    this.activeExplicitSignInTargetUrl = null;
    this.authBlocked = false;
    if (this.source === 'implicit' && (this.auth.token || this.auth.password)) {
      // A verified sign-in selects this endpoint even if discovery defaults change later.
      this.source = 'stored';
      this.persistConnection();
    }
    this.setState('connected', undefined, true);
  }

  reconnect(): void {
    if (this.disposed || this.authBlocked) return;
    this.recovery.reset();
    this.rejectAllPending('Gateway reconnecting');
    this.teardownSocket();
    this.setState('disconnected');
    this.connect();
  }

  disconnect(): void {
    this.disposed = true;
    this.pendingSignIn = undefined;
    this.activeExplicitSignInTargetUrl = null;
    this.pairingCode = undefined;
    this.recovery.dispose();
    this.stopRecoveryEvents?.();
    this.performanceReporter.dispose();
    void this.person.dispose();
    clearGatewayMemoryAuth();
    this.recovery.reset();
    this.rejectAllPending('Client disconnected');
    this.teardownSocket();
    this.setState('disconnected');
  }

  readonly conversations: NativeConversationTransport = {
    readPage: (params) =>
      this.requestResource<NativeSessionReadResult>(Methods.NATIVE_SESSION_READ, params).then(
        (result) => result.data,
      ),
    subscribe: (params) =>
      this.request<NativeSessionSubscribeResult>(Methods.NATIVE_SESSION_SUBSCRIBE, params),
    unsubscribe: (subscriptionId) =>
      this.request(Methods.NATIVE_SESSION_UNSUBSCRIBE, { subscriptionId }),
    onDelta: (listener) =>
      this.subscribe(Events.NATIVE_SESSION_DELTA, (payload) =>
        listener(payload as NativeSessionDeltaPayload),
      ),
  };

  async request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutOrOptions: number | GatewayRequestOptions = DEFAULT_TIMEOUT,
  ): Promise<T> {
    if (this.person.session && !method.startsWith('auth.')) {
      const person = this.person;
      try {
        return await person.withAccess(() => this.rawRequest<T>(method, params, timeoutOrOptions));
      } catch (error) {
        if (person === this.person && hasAuthErrorCode(error, 'AUTH_SESSION_ENDED'))
          this.failPersonRefresh(error);
        throw error;
      }
    }
    return this.rawRequest<T>(method, params, timeoutOrOptions);
  }

  requestResource<T>(
    method: ResourceReadMethod,
    params: unknown,
    signal?: AbortSignal,
    performanceClass?: PerformanceActionClass,
  ): Promise<ResourceReadResult<T>> {
    return requestResourceRead<T>(method, params, <Reply>(observed: boolean) =>
      this.request<Reply>(method, params, {
        timeout: resourceReadTimeout(method) ?? DEFAULT_TIMEOUT,
        performanceClass,
        includeResourceState: observed,
        signal,
      }),
    );
  }

  replaceResourceObservers(
    params: ResourceObserversReplaceParams,
    signal?: AbortSignal,
  ): Promise<ResourceObserversReplaceResult> {
    return this.request(Methods.RESOURCE_OBSERVERS_REPLACE, params, { signal });
  }

  private async rawRequest<T = unknown>(
    method: string,
    params?: unknown,
    timeoutOrOptions: number | GatewayRequestOptions = DEFAULT_TIMEOUT,
  ): Promise<T> {
    const options = normalizeGatewayRequestOptions(timeoutOrOptions, DEFAULT_TIMEOUT);
    if (isPerformanceMethod(method))
      return this.rawRequestUnmeasured<T>(method, params, timeoutOrOptions);
    try {
      return await measureClientRequest(
        this.performance,
        method,
        options.performanceClass ?? performanceActionClass(method),
        (received) => this.rawRequestUnmeasured<T>(method, params, timeoutOrOptions, received),
      );
    } finally {
      this.performanceReporter.schedule();
    }
  }

  private async rawRequestUnmeasured<T = unknown>(
    method: string,
    params?: unknown,
    timeoutOrOptions: number | GatewayRequestOptions = DEFAULT_TIMEOUT,
    received?: (bytes: number) => void,
  ): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('Not connected');
    }

    const options = normalizeGatewayRequestOptions(timeoutOrOptions, DEFAULT_TIMEOUT);
    if (options.signal?.aborted) throw new Error('Resource read aborted');
    const timeout = options.timeout;
    const id = String(++this.reqId);
    const frame: RequestFrame = {
      type: 'req',
      id,
      method,
      params,
      ...(options.includeResourceState ? { resourceRead: { version: 1 as const } } : {}),
    };
    const t0 = performance.now();

    const result = await new Promise<T>((resolve, reject) => {
      let settled = false;
      let unsub: (() => void) | undefined;
      let idle: ReturnType<typeof createIdleRequestTimeout>;
      const abort = () => finish(() => reject(new Error('Resource read aborted')));
      const finish = (next: () => void) => {
        if (settled) return;
        settled = true;
        idle.clear();
        unsub?.();
        options.signal?.removeEventListener('abort', abort);
        this.pending.delete(id);
        next();
      };
      idle = createIdleRequestTimeout({
        timeoutMs: timeout,
        onTimeout: () => {
          finish(() => {
            const suffix = options.extendOnEvent
              ? ` without a matching ${options.extendOnEvent} event`
              : '';
            reject(
              new GatewayRequestTimeoutError(
                `Request ${method} timed out after ${timeout}ms${suffix}`,
              ),
            );
          });
        },
      });

      this.pending.set(id, {
        received,
        includeResourceState: options.includeResourceState,
        resolve: (v: unknown) => {
          finish(() => {
            const dt = performance.now() - t0;
            // Surface slow calls so the source of perceived UI latency is obvious.
            if (dt > 100) console.log(`[gateway] ${method} ${dt.toFixed(0)}ms`);
            resolve(v as T);
          });
        },
        reject: (err: Error) => finish(() => reject(err)),
      });
      options.signal?.addEventListener('abort', abort, { once: true });

      if (options.extendOnEvent) {
        unsub = this.subscribe(options.extendOnEvent, (payload) => {
          if (settled) return;
          if (options.extendWhen && !options.extendWhen(payload)) return;
          idle.extend();
        });
      }

      this.ws!.send(JSON.stringify(frame));
    });
    return result;
  }

  subscribe<T = unknown>(event: string, callback: EventCallback<T>): () => void {
    let set = this.eventSubs.get(event);
    if (!set) {
      set = new Set();
      this.eventSubs.set(event, set);
    }
    set.add(callback as EventCallback);

    return () => {
      set!.delete(callback as EventCallback);
      if (set!.size === 0) this.eventSubs.delete(event);
    };
  }

  onConnectionChange(callback: ConnectionCallback): () => void {
    this.connSubs.add(callback);
    return () => {
      this.connSubs.delete(callback);
    };
  }

  onBinary(callback: BinaryCallback): () => void {
    this.binarySubs.add(callback);
    return () => {
      this.binarySubs.delete(callback);
    };
  }

  private handleResponse(frame: ResponseFrame, bytes: number): void {
    const req = this.pending.get(frame.id);
    if (!req) return;
    req.received?.(bytes);

    if (frame.ok) {
      req.resolve(
        req.includeResourceState
          ? { data: frame.payload, resourceState: frame.resourceState }
          : frame.payload,
      );
    } else {
      req.reject(
        new GatewayRequestError(
          frame.error?.message ?? 'Unknown error',
          frame.error?.code ?? 'UNKNOWN',
          frame.error?.details,
        ),
      );
    }
  }

  private handleEvent(frame: EventFrame): void {
    const subs = this.eventSubs.get(frame.event);
    if (!subs) return;
    for (const cb of subs) {
      try {
        cb(frame.payload);
      } catch {
        /* subscriber error */
      }
    }
  }

  private setState(
    s: ConnectionState,
    reason?: ResourceConnectionReason,
    authorityChanged = false,
  ): void {
    this.recovery.update(s === 'auth_required' ? 'disconnected' : s);
    if (this.state === s && this.resourceReason === reason && !authorityChanged) return;
    this.resourceReason = reason;
    this.state = s;
    for (const cb of this.connSubs) {
      try {
        cb(s);
      } catch {
        /* listener error */
      }
    }
  }

  private rebindPersonSessionForCurrentUrl(): void {
    const previous = this.person;
    void previous.dispose();
    if (this.auth.token && parsePersonSessionToken(this.auth.token, 'fsa')) {
      this.auth = {};
    }
    clearGatewayMemoryAuth();
    this.personUrl = this.url;
    this.personStorage = new CommandCenterPersonSessionStorage([this.url]);
    this.person = this.createPersonClient();
  }

  private advanceGatewayCandidate(): void {
    if (this.urls.length <= 1 || this.activeExplicitSignInTargetUrl !== null) return;
    const previousUrl = this.url;
    this.urlIndex = (this.urlIndex + 1) % this.urls.length;
    this.url = this.urls[this.urlIndex];
    if (this.url !== previousUrl) {
      this.rebindPersonSessionForCurrentUrl();
    }
    this.persistConnection();
  }

  private persistConnection(): void {
    if (isDesktopClient() || this.source === 'implicit') {
      return;
    }
    localStorage.setItem(GATEWAY_URL_STORAGE_KEY, this.url);
    localStorage.setItem(GATEWAY_CANDIDATES_STORAGE_KEY, JSON.stringify(this.urls));
    localStorage.setItem(GATEWAY_SOURCE_STORAGE_KEY, 'stored');
  }

  private scheduleReconnect(): void {
    this.recovery.update('disconnected');
  }

  private rejectAllPending(reason: string): void {
    const pending = [...this.pending.values()];
    for (const req of pending) {
      req.reject(new Error(reason));
    }
  }
}

// Singleton instance
export const gateway = new GatewayClient();
