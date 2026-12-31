// The client half of key-bound sessions (ADR-087): discovery, HTTP refresh and single-use tickets.
// Command Center loads this lazily, so `person-session-client.ts` imports only its types.
import { isRecord } from './recipe/common.js';
import { Methods } from './rpc/registry.js';
import {
  DPOP_DISCOVERY_PATH,
  DPOP_REFRESH_PATH,
  DPOP_TICKET_PATH,
  DPOP_WS_PATH,
  type DpopClaims,
  type DpopSigner,
  type GatewayWsTicket,
  parseGatewayDpopDiscovery,
  parseGatewayWsTicket,
} from './dpop.js';
import {
  hasAuthErrorCode,
  type PersonConnectParams,
  PersonSessionEndedError,
  PersonSessionKeyError,
  type PersonSessionKeys,
} from './person-session-client.js';

const REQUEST_TIMEOUT_MS = 15_000;
/** Renew a nonce or a ticket this long before it expires, so it survives the trip. */
const EXPIRY_MARGIN_MS = 5_000;
/** Longest wait the gateway may ask for that a request sits out by itself. */
const BUSY_WAIT_MS = 5_000;
const BUSY_RETRIES = 2;
/** Longest wait that is remembered: a proof stays in the gateway's replay cache for 130 s. */
const BUSY_LIMIT_MS = 130_000;
/** A gateway or proxy that answers with these is there, only not now. */
const TRY_LATER = [408, 429, 503];

export interface GatewayPersonKeysOptions {
  /** The gateway's `ws://` or `wss://` URL; the HTTP routes are on the same origin. */
  url: string;
  clientKind: 'ui' | 'companion';
  signer: DpopSigner;
  fetch?: typeof fetch;
  /**
   * Refuses a sign-in on every failure of the gateway's HTTP side, also one that an older gateway
   * could cause, instead of starting an unbound session. For a client that would not bind it later.
   */
  bindOrFail?: boolean;
}

interface HeldTicket {
  accessToken: string;
  ticket: string;
  expiresAt: number;
}

interface GatewayReply {
  response: Response;
  body: unknown;
}

function refusal(reply: GatewayReply): Error {
  const body = isRecord(reply.body) ? reply.body : {};
  return Object.assign(
    new Error(
      typeof body.message === 'string'
        ? body.message
        : `The gateway refused this sign-in request (HTTP ${reply.response.status}).`,
    ),
    {
      code: typeof body.code === 'string' ? body.code : 'AUTH_HTTP_FAILED',
      details: body.details,
    },
  );
}

/** One gateway and one device key. Holds a nonce and at most one unused ticket, in memory. */
export class GatewayPersonKeys implements PersonSessionKeys {
  private readonly origin: string;
  private readonly fetch: typeof fetch;
  private nonce: { value: string; expiresAt: number } | null = null;
  private nonceLifetime = 0;
  private held: HeldTicket | null = null;
  /** Routes the gateway asked to leave alone for longer than a request waits. */
  private readonly busy = new Map<string, { until: number; error: Error }>();

  constructor(private readonly options: GatewayPersonKeysOptions) {
    this.origin = new URL(options.url.replace(/^ws/iu, 'http')).origin;
    // Browsers refuse `fetch` called as a method of another object.
    this.fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  /** Starts a session bound to this key, or an unbound one where the gateway takes no proof. */
  async exchange<T>(send: (proof: { dpop?: string }) => Promise<T>): Promise<T> {
    if (!(await this.supported(this.options.bindOrFail === true, true))) return send({});
    const dpop = () => this.socketProof(Methods.AUTH_SESSION_EXCHANGE);
    try {
      return await send({ dpop: await dpop() });
    } catch (error) {
      // Refused before the typed secret was read, so a one-time code is still good.
      if (!hasAuthErrorCode(error, 'AUTH_DPOP_NONCE')) throw error;
      this.nonce = null;
      return send({ dpop: await dpop() });
    }
  }

  async refresh(refreshToken: string, bound: boolean): Promise<unknown> {
    if (!(await this.supported(bound))) return null;
    let body: unknown;
    try {
      body = await this.post(
        DPOP_REFRESH_PATH,
        { version: 1, clientKind: this.options.clientKind, refreshToken },
        refreshToken,
      );
    } catch (error) {
      if (!hasAuthErrorCode(error, 'AUTH_DPOP_KEY_MISMATCH')) throw error;
      // This device lost the key the session is bound to, so the session is over here.
      throw new PersonSessionEndedError(undefined, false);
    }
    const grant = isRecord(body) ? body.grant : undefined;
    const ticket = parseGatewayWsTicket(body);
    const session = isRecord(grant) ? grant.session : undefined;
    if (
      !isRecord(grant) ||
      typeof grant.accessToken !== 'string' ||
      !isRecord(session) ||
      session.keyBound !== true ||
      !ticket
    )
      throw new Error('The gateway returned an invalid device sign-in. Try again.');
    this.hold(grant.accessToken, ticket);
    return grant;
  }

  /**
   * Authenticates one socket with a ticket. A ticket that ended on the way, or a gateway restart
   * that forgot it, gets one new ticket; the second refusal is the caller's.
   */
  async connect<T>(
    accessToken: string,
    send: (params: PersonConnectParams) => Promise<T>,
  ): Promise<T> {
    try {
      return await send(await this.ticketParams(accessToken));
    } catch (error) {
      if (
        !hasAuthErrorCode(error, 'AUTH_TICKET_INVALID') &&
        !hasAuthErrorCode(error, 'AUTH_DPOP_NONCE')
      )
        throw error;
      this.nonce = null;
      this.held = null;
      return send(await this.ticketParams(accessToken));
    }
  }

  private async ticketParams(accessToken: string): Promise<PersonConnectParams> {
    const held = this.held;
    this.held = null;
    let ticket = held?.accessToken === accessToken && Date.now() < held.expiresAt && held.ticket;
    if (!ticket) {
      if (!(await this.supported(true))) throw new PersonSessionKeyError();
      const issued = parseGatewayWsTicket(
        await this.post(
          DPOP_TICKET_PATH,
          { version: 1, clientKind: this.options.clientKind },
          accessToken,
          { Authorization: `DPoP ${accessToken}` },
        ),
      );
      if (!issued) throw new Error('The gateway returned an invalid connection ticket. Try again.');
      ticket = issued.ticket;
    }
    return { ticket, dpop: await this.socketProof(Methods.AUTH_CONNECT, ticket) };
  }

  /** The first ticket of a refresh is for the socket that asked; another may take its own. */
  private hold(accessToken: string, { ticket, ticketExpiresInMs }: GatewayWsTicket): void {
    this.held = {
      accessToken,
      ticket,
      expiresAt: Date.now() + ticketExpiresInMs - EXPIRY_MARGIN_MS,
    };
  }

  private async socketProof(rpc: string, credential?: string): Promise<string> {
    return this.proof({ htm: 'GET', htu: this.origin + DPOP_WS_PATH, rpc, credential });
  }

  private async proof(claims: Omit<DpopClaims, 'nonce'>): Promise<string> {
    if (!(await this.supported(true)) || !this.nonce) throw new PersonSessionKeyError();
    return this.options.signer.sign({ ...claims, nonce: this.nonce.value });
  }

  /**
   * Whether the gateway takes key-bound sign-ins, with a usable nonce as a side effect. No answer
   * or a 5xx throws only when `strict`: across origins a browser gets no answer from an older
   * gateway either, and a proxy that forwards only `/ws` may answer 502. `refusals` throws on an
   * answer that says to try later.
   */
  private async supported(strict: boolean, refusals = strict): Promise<boolean> {
    if (this.nonce && Date.now() < this.nonce.expiresAt) return true;
    this.nonce = null;
    let reply: GatewayReply;
    try {
      reply = await this.request(DPOP_DISCOVERY_PATH, { method: 'GET' });
    } catch (error) {
      if (strict) throw error;
      // Nothing was sent yet, and today's WebSocket sign-in does not need this route.
      return false;
    }
    const { status } = reply.response;
    if ((strict && status >= 500) || (refusals && TRY_LATER.includes(status))) throw refusal(reply);
    const discovery = reply.response.ok ? parseGatewayDpopDiscovery(reply.body) : null;
    if (!discovery) return false;
    this.nonceLifetime = discovery.nonceExpiresInMs;
    this.remember(discovery.nonce);
    return true;
  }

  private remember(nonce: string): void {
    this.nonce = { value: nonce, expiresAt: Date.now() + this.nonceLifetime - EXPIRY_MARGIN_MS };
  }

  private async post(
    path: string,
    body: Record<string, unknown>,
    credential: string,
    headers: Record<string, string> = {},
  ): Promise<unknown> {
    const resting = this.busy.get(path);
    if (resting && Date.now() < resting.until) throw resting.error;
    for (let renewed = false, busy = 0; ; ) {
      const proof = await this.proof({ htm: 'POST', htu: this.origin + path, credential });
      const reply = await this.request(path, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json', DPoP: proof },
        body: JSON.stringify(body),
      });
      const nonce = isRecord(reply.body) ? reply.body.nonce : undefined;
      if (typeof nonce === 'string' && nonce) this.remember(nonce);
      if (reply.response.ok) return reply.body;
      const error = refusal(reply);
      const wait = Number(reply.response.headers.get('Retry-After')) * 1000;
      if (hasAuthErrorCode(error, 'AUTH_DPOP_NONCE') && !renewed) renewed = true;
      else if (wait > 0 && wait <= BUSY_WAIT_MS && busy < BUSY_RETRIES) {
        busy += 1;
        await new Promise((resolve) => setTimeout(resolve, wait));
      } else {
        // Reconnects come faster than this, so they get the same answer without a request.
        if (wait > 0)
          this.busy.set(path, { until: Date.now() + Math.min(wait, BUSY_LIMIT_MS), error });
        throw error;
      }
    }
  }

  private async request(path: string, init: RequestInit): Promise<GatewayReply> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await this.fetch(this.origin + path, {
        ...init,
        credentials: 'omit',
        redirect: 'error',
        signal: abort.signal,
      });
      let body: unknown;
      try {
        body = JSON.parse(await response.text());
      } catch (error) {
        // The status alone says to try later, also when its body breaks off.
        if (TRY_LATER.includes(response.status)) return { response, body: undefined };
        if (!(error instanceof SyntaxError)) throw error;
        // Another app behind the same origin answers with its own page: no Farmslot shape.
        body = undefined;
      }
      return { response, body };
    } finally {
      clearTimeout(timer);
    }
  }
}
