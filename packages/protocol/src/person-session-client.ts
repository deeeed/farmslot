import { isRecord } from './recipe/common.js';
import {
  parsePersonDeviceSession,
  parsePersonSessionAuth,
  parsePersonSessionGrant,
  type PersonDeviceSession,
  type PersonSessionAuth,
  type PersonSessionExchangeParams,
  type PersonSessionGrant,
} from './rpc/auth.js';
import { Methods } from './rpc/registry.js';

export interface PersonSessionStorage {
  load(): Promise<unknown>;
  save(value: PersonSessionAuth | null): Promise<void>;
}

/** Interactive transports keep these fields out of auth.connect serialization. */
export interface InteractiveGatewayCredentials {
  token?: string;
  password?: string;
  sessionStorage?: PersonSessionStorage;
  explicitPersonSignIn?: boolean;
  personSessionRequired?: boolean;
}

/** The device sign-in commands; none is a cached resource read. */
export type PersonSessionMethod =
  | typeof Methods.AUTH_SESSION_EXCHANGE
  | typeof Methods.AUTH_SESSION_REFRESH
  | typeof Methods.AUTH_SESSION_LIST
  | typeof Methods.AUTH_SESSION_REVOKE;

/** What `auth.connect` presents for a person: an access token, or for a bound session a ticket. */
export type PersonConnectParams = { token: string } | { ticket: string; dpop: string };

/** This device's key at one gateway (ADR-087); `person-session-keys.ts` implements it. */
export interface PersonSessionKeys {
  exchange<T>(send: (proof: { dpop?: string }) => Promise<T>): Promise<T>;
  /**
   * Null when the gateway has no key-bound sign-in. Throws `PersonSessionEndedError` when another
   * device's key holds the session.
   */
  refresh(refreshToken: string, bound: boolean): Promise<unknown>;
  connect<T>(accessToken: string, send: (params: PersonConnectParams) => Promise<T>): Promise<T>;
}

export interface PersonSessionClientOptions {
  storage: PersonSessionStorage;
  /** Null where this client cannot sign, or does not bind the session it holds. */
  keys?: (session: PersonDeviceSession | null) => Promise<PersonSessionKeys | null>;
  /** The optional access token authenticates this request, never the refresh token. */
  request(method: PersonSessionMethod, params: unknown, accessToken?: string): Promise<unknown>;
  now?: () => number;
  /** Connected clients re-authenticate their socket and update HTTP credentials here. */
  onAccess?: (grant: PersonSessionGrant) => Promise<void>;
}

/** Refresh metadata may advance in another client; the selected authority stays stable. */
export function samePersonSessionAuthority(
  left: PersonSessionAuth,
  right: PersonSessionAuth,
): boolean {
  return (
    left.session.id === right.session.id &&
    left.session.principalId === right.session.principalId &&
    left.session.principalGeneration === right.session.principalGeneration &&
    left.refreshToken === right.refreshToken
  );
}

export class PersonSessionEndedError extends Error {
  readonly code = 'AUTH_SESSION_ENDED';
  /**
   * `details` is the gateway's own refusal, which names the ways to sign in again. `confirmed` is
   * false when the session ended only for this device and the gateway may still have it.
   */
  constructor(
    readonly details?: unknown,
    readonly confirmed = true,
  ) {
    super('Your device sign-in has ended. Sign in again.');
    this.name = 'PersonSessionEndedError';
  }
}

/** A bound session that cannot prove its key here. Its token is never offered instead. */
export class PersonSessionKeyError extends Error {
  readonly code = 'AUTH_DPOP_UNAVAILABLE';
  constructor() {
    super('Your device sign-in key is unavailable. Sign in again.');
  }
}

export class PersonSessionChangedError extends Error {
  constructor() {
    super('The selected sign-in changed while the request was in flight.');
    this.name = 'PersonSessionChangedError';
  }
}

/**
 * Thrown by `onAccess` when durable session storage already committed the new grant,
 * but the socket that initiated sign-in was replaced before handshake completion.
 * `PersonSessionClient` keeps the committed session in memory so the replacement socket
 * can authenticate with it immediately without restarting.
 */
export class PersonSessionCommittedError extends Error {
  constructor(message = 'Gateway connection changed after the device session was saved.') {
    super(message);
    this.name = 'PersonSessionCommittedError';
  }
}

export function hasAuthErrorCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

/** Presents an access token, or for a bound session a ticket. Never the token of a bound one. */
export async function connectPersonSession<T>(
  session: PersonDeviceSession | undefined,
  keys: PersonSessionKeys | null,
  accessToken: string,
  send: (params: PersonConnectParams) => Promise<T>,
): Promise<T> {
  if (!session?.keyBound) return send({ token: accessToken });
  if (!keys) throw new PersonSessionKeyError();
  return keys.connect(accessToken, send);
}

/** One instance belongs to one explicitly selected gateway profile. */
export class PersonSessionClient {
  private saved: PersonSessionAuth | null = null;
  private grant: PersonSessionGrant | null = null;
  private accessDeadline = 0;
  private loadTask: Promise<void> | null = null;
  private refreshTask: Promise<string> | null = null;
  private exchangeTask: Promise<string> | null = null;
  private writeTask: Promise<void> | null = null;
  private generation = 0;
  private disposed = false;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private refreshFailure: ((error: unknown) => void) | undefined;
  private readonly now: () => number;

  constructor(private readonly options: PersonSessionClientOptions) {
    this.now = options.now ?? Date.now;
  }

  get session(): PersonDeviceSession | null {
    return this.disposed ? null : (this.saved?.session ?? null);
  }

  get currentAccessToken(): string | null {
    return !this.disposed && this.grant && this.now() < this.accessDeadline
      ? this.grant.accessToken
      : null;
  }

  async restore(): Promise<void> {
    if (!this.loadTask) {
      const generation = this.generation;
      this.loadTask = (async () => {
        const saved = await this.options.storage.load();
        this.assertCurrent(generation);
        const parsed = saved === null ? null : parsePersonSessionAuth(saved);
        if (saved !== null && !parsed)
          throw new Error('The saved device sign-in is invalid. Sign in again.');
        this.saved = parsed;
      })();
    }
    const task = this.loadTask;
    try {
      await task;
    } catch (error) {
      if (this.loadTask === task) this.loadTask = null;
      throw error;
    }
  }

  async exchange(params: PersonSessionExchangeParams): Promise<string> {
    const generation = ++this.generation;
    this.clearTimer();
    this.refreshTask = null;
    const task = (async () => {
      const send = (proof: { dpop?: string }) =>
        this.options.request(Methods.AUTH_SESSION_EXCHANGE, { ...params, ...proof });
      const keys = await this.keys(null);
      const grant = await (keys ? keys.exchange(send) : send({}));
      const accepted = await this.adopt(grant, generation);
      this.loadTask = Promise.resolve();
      return accepted.accessToken;
    })();
    this.exchangeTask = task;
    try {
      return await task;
    } finally {
      if (this.exchangeTask === task) this.exchangeTask = null;
    }
  }

  async accessToken(forceRefresh = false): Promise<string> {
    if (this.exchangeTask) {
      try {
        return await this.exchangeTask;
      } catch (error) {
        if (!(error instanceof PersonSessionCommittedError)) throw error;
        // The exchange already committed its session before its initiating socket was replaced;
        // fall through to refresh on the replacement socket immediately.
      }
    }
    await this.restore();
    if (this.exchangeTask) {
      try {
        return await this.exchangeTask;
      } catch (error) {
        if (!(error instanceof PersonSessionCommittedError)) throw error;
      }
    }
    this.assertCurrent(this.generation);
    if (!forceRefresh && this.grant && this.now() < this.accessDeadline - 30_000)
      return this.grant.accessToken;
    if (this.refreshTask) {
      try {
        return await this.refreshTask;
      } catch (error) {
        if (!(error instanceof PersonSessionCommittedError)) throw error;
      }
    }
    if (!this.saved) throw new PersonSessionEndedError();
    const generation = this.generation;
    const expected = this.saved;
    const refreshToken = expected.refreshToken;
    const task = (async () => {
      let grant: unknown;
      try {
        const session = await this.latestBinding(expected);
        const keys = await this.keys(session);
        grant = await keys?.refresh(refreshToken, session.keyBound === true);
        // Never for a bound session: hiding the key routes must not make it show its token. Read
        // again, because another tab may have bound it while the gateway was asked.
        if (!grant && (await this.latestBinding(expected)).keyBound)
          throw new PersonSessionKeyError();
        grant ??= await this.options.request(Methods.AUTH_SESSION_REFRESH, { refreshToken });
      } catch (error) {
        this.assertCurrent(generation);
        if (!hasAuthErrorCode(error, 'AUTH_SESSION_ENDED')) throw error;
        await this.clear(generation);
        throw error instanceof PersonSessionEndedError
          ? error
          : new PersonSessionEndedError(isRecord(error) ? error.details : undefined);
      }
      const accepted = await this.adopt(grant, generation, expected);
      return accepted.accessToken;
    })();
    this.refreshTask = task;
    try {
      return await task;
    } finally {
      if (this.refreshTask === task) this.refreshTask = null;
    }
  }

  /** Authenticates a socket as this session; `send` runs again if its ticket ended on the way. */
  async connect<T>(
    accessToken: string,
    send: (params: PersonConnectParams) => Promise<T>,
  ): Promise<T> {
    const session = this.saved?.session;
    const keys = session?.keyBound ? await this.keys(session) : null;
    return connectPersonSession(session, keys, accessToken, send);
  }

  /**
   * Another tab or process may have bound this session since it was loaded here. Once seen, that
   * stays: an older client may drop `keyBound` from storage again.
   */
  private async latestBinding(held: PersonSessionAuth): Promise<PersonDeviceSession> {
    if (held.session.keyBound) return held.session;
    const stored = parsePersonSessionAuth(await this.options.storage.load());
    if (stored?.session.keyBound && samePersonSessionAuthority(stored, held))
      held.session = { ...held.session, keyBound: true };
    return held.session;
  }

  private async keys(session: PersonDeviceSession | null): Promise<PersonSessionKeys | null> {
    try {
      return (await this.options.keys?.(session)) ?? null;
    } catch (error) {
      if (session?.keyBound) throw error;
      // A device that cannot open its key store still signs in, unbound as before.
      return null;
    }
  }

  async list(): Promise<PersonDeviceSession[]> {
    const result = await this.requestWithAccess(Methods.AUTH_SESSION_LIST, {});
    if (!isRecord(result) || !Array.isArray(result.sessions))
      throw new Error('Invalid signed-in device list.');
    return result.sessions.map((value: unknown) => {
      const session = parsePersonDeviceSession(value);
      if (!session) throw new Error('Invalid signed-in device metadata.');
      return session;
    });
  }

  async revoke(sessionId: string): Promise<void> {
    const generation = this.generation;
    const result = await this.requestWithAccess(Methods.AUTH_SESSION_REVOKE, { sessionId });
    this.assertCurrent(generation);
    const session = isRecord(result) ? parsePersonDeviceSession(result.session) : null;
    if (!session || session.id !== sessionId || session.revokedAt === null)
      throw new Error('The gateway did not confirm device sign-out. Try again.');
    if (this.saved?.session.id === sessionId) await this.clear(generation);
  }

  /**
   * The caller confirms first. A transport failure preserves the saved login for retry. False when
   * the login was only forgotten here, and the gateway may still list the session.
   */
  async signOut(): Promise<boolean> {
    await this.restore();
    this.clearTimer();
    if (!this.saved) return true;
    try {
      await this.revoke(this.saved.session.id);
    } catch (error) {
      if (error instanceof PersonSessionKeyError) {
        // Without its key the session can never be used or revoked from here again.
        await this.clear(this.generation);
        return false;
      }
      // A rejected refresh already cleared this confirmed expired/revoked session.
      if (!(error instanceof PersonSessionEndedError)) throw error;
      return error.confirmed;
    }
    return true;
  }

  /** Command Center and Companion keep idle sockets authenticated; CLI does not start a loop. */
  startRefresh(onFailure: (error: unknown) => void): void {
    this.refreshFailure = onFailure;
    this.scheduleRefresh();
  }

  stopRefresh(): void {
    this.refreshFailure = undefined;
    this.clearTimer();
  }

  /** Await before replacing this profile's storage adapter. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.generation += 1;
    this.stopRefresh();
    await this.writeTask;
  }

  async withAccess<T>(operation: (accessToken: string) => Promise<T>): Promise<T> {
    const generation = this.generation;
    const accessToken = await this.accessToken();
    this.assertCurrent(generation);
    let result: T;
    try {
      result = await operation(accessToken);
    } catch (error) {
      this.assertCurrent(generation);
      if (!hasAuthErrorCode(error, 'AUTH_SESSION_ENDED')) throw error;
      const renewed = await this.accessToken(true);
      this.assertCurrent(generation);
      result = await operation(renewed);
    }
    this.assertCurrent(generation);
    return result;
  }

  private requestWithAccess(method: PersonSessionMethod, params: unknown): Promise<unknown> {
    return this.withAccess((accessToken) => this.options.request(method, params, accessToken));
  }

  private async adopt(
    value: unknown,
    generation: number,
    expected?: PersonSessionAuth,
  ): Promise<PersonSessionGrant> {
    this.assertCurrent(generation);
    const grant = parsePersonSessionGrant(value);
    const lifetime = grant
      ? Date.parse(grant.accessExpiresAt) - Date.parse(grant.session.lastRefreshedAt)
      : 0;
    if (!grant || lifetime <= 0 || lifetime > 3600_000)
      throw new Error('The gateway returned an invalid or expired device sign-in. Try again.');
    if (expected && !samePersonSessionAuthority(grant, expected))
      throw new Error('The gateway refresh changed the selected device sign-in. Sign in again.');
    if (expected?.session.keyBound && !grant.session.keyBound) throw new PersonSessionKeyError();
    const saved = { session: grant.session, refreshToken: grant.refreshToken };
    const previousSaved = this.saved;
    const previousGrant = this.grant;
    const previousDeadline = this.accessDeadline;
    await this.persist(saved, generation);
    this.assertCurrent(generation);
    this.saved = saved;
    this.grant = grant;
    // The gateway owns UTC expiry. Plan renewal from its issued lifetime, not a device's clock offset.
    this.accessDeadline = this.now() + lifetime;
    try {
      await this.options.onAccess?.(grant);
    } catch (error) {
      if (error instanceof PersonSessionCommittedError) {
        if (!this.disposed && generation === this.generation) {
          // Storage already committed `saved`; keep it adopted and mark restore synced,
          // clearing only the old socket's cached access grant so the replacement socket refreshes cleanly.
          this.grant = null;
          this.accessDeadline = 0;
          this.loadTask = Promise.resolve();
        }
        throw error;
      }
      // A fresh exchange whose follow-up verification or commit failed must not stay adopted in
      // memory, or the caller cannot retry signing in without signing out an uncommitted session.
      if (!expected && !this.disposed && generation === this.generation) {
        this.saved = previousSaved;
        this.grant = previousGrant;
        this.accessDeadline = previousDeadline;
      }
      throw error;
    }
    this.assertCurrent(generation);
    this.scheduleRefresh();
    return grant;
  }

  private async clear(generation: number): Promise<void> {
    await this.persist(null, generation);
    this.assertCurrent(generation);
    this.generation += 1;
    this.saved = null;
    this.grant = null;
    this.accessDeadline = 0;
    this.loadTask = Promise.resolve();
    this.clearTimer();
  }

  private async persist(value: PersonSessionAuth | null, generation: number): Promise<void> {
    if (this.writeTask) await this.writeTask;
    this.assertCurrent(generation);
    const task = this.options.storage.save(value);
    this.writeTask = task;
    try {
      await task;
    } finally {
      if (this.writeTask === task) this.writeTask = null;
    }
  }

  private assertCurrent(generation: number): void {
    if (this.disposed || generation !== this.generation) throw new PersonSessionChangedError();
  }

  private clearTimer(): void {
    if (this.refreshTimer !== undefined) clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
  }

  private scheduleRefresh(): void {
    this.clearTimer();
    if (!this.refreshFailure || !this.grant || this.disposed) return;
    const generation = this.generation;
    const onFailure = this.refreshFailure;
    this.refreshTimer = setTimeout(
      () => {
        this.refreshTimer = undefined;
        this.accessToken(true).catch((error: unknown) => {
          // A superseded loop must not report into another sign-in or a disposed client.
          if (this.disposed || generation !== this.generation) return;
          onFailure(error);
        });
      },
      Math.max(0, this.accessDeadline - this.now() - 30_000),
    );
  }
}
