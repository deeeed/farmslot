// The HTTP side of key-bound sign-in (ADR-087): discovery, refresh, and a ticket for one socket.
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  assertSessionKey,
  CredentialStoreRefusalError,
  gatewaySignInMethods,
} from '@farmslot/credential-store';
import { isRecord, parsePersonSessionToken } from '@farmslot/protocol';
import {
  DPOP_DISCOVERY_PATH,
  DPOP_REFRESH_PATH,
  DPOP_TICKET_PATH,
  type GatewayDpopDiscovery,
  type GatewayWsTicket,
} from '@farmslot/protocol/dpop';

import { GatewayMethodError } from '../core/method-error.js';

import { authRateLimitApplies, type GatewayAuthRuntime, resolveRequestIp } from './auth.js';
import { checkDpopProof, keyProof, spendDpopProof } from './dpop.js';
import { DPOP_NONCE_LIFETIME_MS } from './dpop-replay.js';
import { invalid, keys, text } from './person-request.js';
import { type PersonSessionRef, WS_TICKET_LIFETIME_MS, type WsTicketGrant } from './ws-tickets.js';

const MAX_BODY_BYTES = 8 * 1024;
/** Tickets of one session leave within seconds, by use or by age. */
const TICKET_RETRY_SECONDS = 2;
const BUSY_RETRY_SECONDS = 5;

const ROUTES: Record<string, 'GET' | 'POST'> = {
  [DPOP_DISCOVERY_PATH]: 'GET',
  [DPOP_REFRESH_PATH]: 'POST',
  [DPOP_TICKET_PATH]: 'POST',
};

/** `use_dpop_nonce` and its neighbours are RFC 9449's names; clients act on `code`. */
const REFUSALS: Record<string, { status: number; error: string }> = {
  INVALID_PARAMS: { status: 400, error: 'invalid_request' },
  AUTH_DPOP_NONCE: { status: 401, error: 'use_dpop_nonce' },
  AUTH_DPOP_INVALID: { status: 401, error: 'invalid_dpop_proof' },
  AUTH_MEMBERSHIP_UNVERIFIED: { status: 403, error: 'temporarily_unavailable' },
  AUTH_MEMBERSHIP_SUSPENDED: { status: 403, error: 'access_denied' },
  AUTH_RATE_LIMITED: { status: 429, error: 'rate_limited' },
  AUTH_DPOP_BUSY: { status: 503, error: 'temporarily_unavailable' },
};
const REFUSED = { status: 401, error: 'invalid_token' };

/** A refusal that says when to come back. */
class RetryLater extends GatewayMethodError {
  constructor(
    code: string,
    message: string,
    readonly seconds: number,
  ) {
    super(code, message);
  }
}

export function isDpopRoute(req: IncomingMessage, runtime: GatewayAuthRuntime): boolean {
  return runtime.dpop.mode !== 'off' && req.url !== undefined && Object.hasOwn(ROUTES, req.url);
}

export async function serveDpopRoute(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: GatewayAuthRuntime,
): Promise<void> {
  const path = req.url ?? '';
  if (req.method !== ROUTES[path]) {
    res.writeHead(405, { Allow: ROUTES[path], 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  if (path === DPOP_DISCOVERY_PATH) return send(res, 200, discovery(runtime));
  const clientIp = resolveRequestIp(req, runtime.store.env);
  const limited = authRateLimitApplies(runtime, clientIp);
  const { limiter } = runtime;
  const refused = limited ? limiter.check(clientIp) : null;
  if (refused) {
    const seconds = Math.ceil((refused.retryAfterMs ?? 1000) / 1000);
    refuse(
      res,
      runtime,
      new RetryLater('AUTH_RATE_LIMITED', 'Too many sign-in attempts.', seconds),
    );
    return;
  }
  // Counted as failed while it runs, as over WebSocket, so attempts still verifying count too.
  const attempt = limited ? limiter.recordFailure(clientIp) : undefined;
  try {
    const body = await readBody(req);
    if (path === DPOP_REFRESH_PATH) send(res, 200, await refresh(req, body, runtime));
    else send(res, 201, await issueTicket(req, body, runtime));
    if (limited) limiter.reset(clientIp);
  } catch (error) {
    const refusal = asRefusal(error, runtime);
    // A full store is this gateway's state, not a wrong guess.
    if (attempt && (refusal instanceof RetryLater || refusal.code === 'AUTH_DPOP_BUSY'))
      limiter.release(attempt);
    refuse(res, runtime, refusal);
  }
}

function discovery({ dpop }: GatewayAuthRuntime): GatewayDpopDiscovery {
  return {
    version: 1,
    instance: dpop.instance,
    mode: dpop.mode === 'required' ? 'required' : 'optional',
    algs: ['ES256'],
    nonce: dpop.nonces.issue(),
    nonceExpiresInMs: DPOP_NONCE_LIFETIME_MS,
  };
}

async function refresh(
  req: IncomingMessage,
  body: Record<string, unknown>,
  runtime: GatewayAuthRuntime,
) {
  keys(body, ['version', 'clientKind', 'refreshToken']);
  const clientKind = requestedClient(body);
  const refreshToken = text(body.refreshToken);
  const { dpop, writer, github } = runtime;
  const proof = checkDpopProof(
    dpop,
    req.headers.dpop,
    { htm: 'POST', path: DPOP_REFRESH_PATH, host: req.headers.host },
    refreshToken,
  );
  const grant = await writer.refreshPersonSession(
    refreshToken,
    async (session) => {
      assertSessionKey(session, proof.jkt);
      if (!dpop.tickets.hasRoom(session.id)) throw ticketLimit();
      await github.checkBeforeRefresh(session);
    },
    keyProof(dpop, proof),
  );
  const access = parsePersonSessionToken(grant.accessToken, 'fsa');
  if (!access) throw new Error('A refresh issued a malformed access token.');
  const authentication: PersonSessionRef = {
    kind: 'person-session',
    sessionId: grant.session.id,
    accessId: access.id,
  };
  return { ...ticketFor(runtime, { authentication, jkt: proof.jkt, clientKind }), grant };
}

async function issueTicket(
  req: IncomingMessage,
  body: Record<string, unknown>,
  runtime: GatewayAuthRuntime,
): Promise<GatewayWsTicket> {
  keys(body, ['version', 'clientKind']);
  const clientKind = requestedClient(body);
  const accessToken = /^DPoP (\S+)$/iu.exec(req.headers.authorization ?? '')?.[1];
  if (!accessToken || !parsePersonSessionToken(accessToken, 'fsa')) throw invalid();
  const { dpop, resolver, store } = runtime;
  const proof = checkDpopProof(
    dpop,
    req.headers.dpop,
    { htm: 'POST', path: DPOP_TICKET_PATH, host: req.headers.host },
    accessToken,
  );
  const resolved = await resolver.resolveSecret(accessToken, 'token');
  if (!resolved.ok) throw accessRefusal(resolved.reason);
  const { authentication } = resolved;
  if (authentication?.kind !== 'person-session') throw invalid();
  const session = store.snapshot().personSessions.find(({ id }) => id === authentication.sessionId);
  // Only a refresh binds a session: an access token must not choose the key.
  if (session?.dpopJkt === undefined)
    throw new GatewayMethodError(
      'AUTH_DPOP_INVALID',
      'This sign-in is not bound to a device key yet. Refresh it with a proof first.',
    );
  assertSessionKey(session, proof.jkt);
  if (!dpop.tickets.hasRoom(session.id)) throw ticketLimit();
  spendDpopProof(dpop, proof);
  return ticketFor(runtime, { authentication, jkt: proof.jkt, clientKind });
}

function ticketFor({ dpop }: GatewayAuthRuntime, grant: WsTicketGrant): GatewayWsTicket {
  const ticket = dpop.tickets.issue(grant);
  if (!ticket) throw ticketLimit();
  return {
    version: 1,
    ticket,
    ticketExpiresInMs: WS_TICKET_LIFETIME_MS,
    nonce: dpop.nonces.issue(),
  };
}

function ticketLimit(): RetryLater {
  return new RetryLater(
    'AUTH_RATE_LIMITED',
    'Too many connection tickets are waiting to be used. Try again shortly.',
    TICKET_RETRY_SECONDS,
  );
}

function requestedClient(body: Record<string, unknown>): 'ui' | 'companion' {
  if (body.version !== 1 || (body.clientKind !== 'ui' && body.clientKind !== 'companion'))
    throw invalid();
  return body.clientKind;
}

function accessRefusal(reason: string): GatewayMethodError {
  if (reason === 'membership_unverified')
    return new GatewayMethodError(
      'AUTH_MEMBERSHIP_UNVERIFIED',
      'GitHub has not confirmed your membership recently. Try again later.',
    );
  return reason === 'session_ended'
    ? new GatewayMethodError(
        'AUTH_SESSION_ENDED',
        'Your device sign-in has expired or was revoked. Sign in again.',
      )
    : new GatewayMethodError('AUTH_FAILED', 'Gateway authentication failed.');
}

/** Stops reading at the limit but lets the connection drain, so the refusal still arrives. */
function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
      else {
        chunks.length = 0;
        reject(invalid());
      }
    });
    req.on('error', reject);
    req.on('end', () => {
      if (size > MAX_BODY_BYTES) return;
      let value: unknown;
      try {
        value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        // Not JSON is one more malformed request.
        value = undefined;
      }
      if (isRecord(value)) resolve(value);
      else reject(invalid());
    });
  });
}

function asRefusal(error: unknown, runtime: GatewayAuthRuntime): GatewayMethodError {
  if (error instanceof GatewayMethodError) return error;
  if (error instanceof CredentialStoreRefusalError)
    return new GatewayMethodError(error.diagnostic ?? 'AUTH_FAILED', error.message, {
      // A signed-out client offers the ways to sign in again.
      details: { signIn: gatewaySignInMethods(runtime.store.snapshot()) },
    });
  throw error;
}

function refuse(
  res: ServerResponse,
  { dpop }: GatewayAuthRuntime,
  refusal: GatewayMethodError,
): void {
  const { status, error } = REFUSALS[refusal.code] ?? REFUSED;
  if (refusal instanceof RetryLater) res.setHeader('Retry-After', String(refusal.seconds));
  else if (refusal.code === 'AUTH_DPOP_BUSY')
    res.setHeader('Retry-After', String(BUSY_RETRY_SECONDS));
  if (status === 401) res.setHeader('WWW-Authenticate', `DPoP error="${error}", algs="ES256"`);
  // An oversized body is still arriving; the next request needs a clean connection.
  if (status === 400) res.setHeader('Connection', 'close');
  send(res, status, {
    error,
    code: refusal.code,
    message: refusal.message,
    details: refusal.details,
    nonce: dpop.nonces.issue(),
  });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
