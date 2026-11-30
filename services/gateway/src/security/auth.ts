import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import os from 'node:os';

import {
  type AuthenticationRef,
  type GatewayAuthClientKind,
  type GatewayAuthConnectParams,
  passwordProtectedHost,
  passwordTransportMessage,
  type Principal,
} from '@farmslot/protocol';
import { isLoopbackHost } from '@farmslot/protocol/node/loopback-host';

import { isConfiguredTrustedProxyPeer, shouldTrustProxyHeaders } from '../core/listen-address.js';
import { GatewayMethodError } from '../core/method-error.js';

export { shouldTrustProxyHeaders };

import { authorizeGatewayHttp, type GatewayHttpResource } from './authorization.js';
import { CredentialStoreRuntime } from './credential-store.js';
import { CredentialStoreWriter } from './credential-store-writer.js';
import { PrincipalResolver } from './principal-resolver.js';

export type GatewayAuthMode = 'none' | 'token' | 'password';

export interface ResolvedGatewayAuth {
  mode: GatewayAuthMode;
  source: 'store' | 'default-none';
}

export interface GatewayAuthSession {
  authenticated: boolean;
  clientKind?: GatewayAuthClientKind;
  authMode?: GatewayAuthMode;
  authenticatedAt?: number;
  authentication?: AuthenticationRef;
}

export interface GatewayAuthRuntime {
  auth: ResolvedGatewayAuth;
  limiter: GatewayAuthRateLimiter;
  store: CredentialStoreRuntime;
  writer: CredentialStoreWriter;
  resolver: PrincipalResolver;
  onAuthenticationPoll?: () => void;
  /** Maximum concurrent password scrypt verifications admitted gateway-wide across all clients. */
  maxConcurrentPasswordVerifications?: number;
}

export interface GatewayAuthResult {
  ok: boolean;
  mode?: GatewayAuthMode;
  reason?: string;
  rateLimited?: boolean;
  retryAfterMs?: number;
  authentication?: AuthenticationRef;
  principal?: Principal;
}

export class GatewayAuthError extends Error {
  constructor(
    message: string,
    readonly code = 'AUTH_REQUIRED',
  ) {
    super(message);
    this.name = 'GatewayAuthError';
  }
}

const DEFAULT_RATE_LIMIT_MAX = 8;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const AUTH_HEADER_PREFIX = 'Bearer ';
const HTTP_AUTH_COOKIE = 'farmslot_gateway_credential';

interface RateLimitBucket {
  count: number;
  resetAt: number;
}

export interface RateLimitReservation {
  readonly key: string;
  readonly bucket: RateLimitBucket;
}

export class GatewayAuthRateLimiter {
  private readonly buckets = new Map<string, RateLimitBucket>();

  constructor(
    private readonly maxAttempts = DEFAULT_RATE_LIMIT_MAX,
    private readonly windowMs = DEFAULT_RATE_LIMIT_WINDOW_MS,
  ) {}

  check(key: string): GatewayAuthResult | null {
    const bucket = this.buckets.get(key);
    if (!bucket) return null;
    const now = Date.now();
    if (bucket.resetAt <= now) {
      this.buckets.delete(key);
      return null;
    }
    if (bucket.count < this.maxAttempts) return null;
    return {
      ok: false,
      reason: 'rate_limited',
      rateLimited: true,
      retryAfterMs: bucket.resetAt - now,
    };
  }

  recordFailure(key: string): RateLimitReservation {
    const now = Date.now();
    const existing = this.buckets.get(key);
    if (!existing || existing.resetAt <= now) {
      const bucket: RateLimitBucket = { count: 1, resetAt: now + this.windowMs };
      this.buckets.set(key, bucket);
      return { key, bucket };
    }
    existing.count += 1;
    return { key, bucket: existing };
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  /**
   * Undo one in-flight admission after success without clearing prior failures or subtracting
   * from a newer rate-limit window created after the original bucket expired.
   */
  release(reservation: RateLimitReservation): void {
    const existing = this.buckets.get(reservation.key);
    if (!existing || existing !== reservation.bucket) return;
    if (existing.count <= 1 || existing.resetAt <= Date.now()) {
      this.buckets.delete(reservation.key);
      return;
    }
    existing.count -= 1;
  }
}

export function resolveGatewayAuth(env: NodeJS.ProcessEnv = process.env): ResolvedGatewayAuth {
  const store = new CredentialStoreRuntime(env);
  return store.isActivated()
    ? { mode: 'token', source: 'store' }
    : { mode: 'none', source: 'default-none' };
}

export function createGatewayAuthRuntime(
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now,
): GatewayAuthRuntime {
  const auth = resolveGatewayAuth(env);
  const store = new CredentialStoreRuntime(env);
  const resolver = new PrincipalResolver(
    store,
    {
      bindIsLoopbackOnly: isLoopbackHost(env.GATEWAY_HOST?.trim() || '127.0.0.1'),
      trustProxyHeaders: shouldTrustProxyHeaders(env),
      machine: os.hostname().replace(/\.local$/u, ''),
    },
    now,
  );
  return {
    auth,
    limiter: new GatewayAuthRateLimiter(),
    store,
    writer: new CredentialStoreWriter(store, false, now),
    resolver,
  };
}

export function initializeGatewayIdentity(
  runtime: GatewayAuthRuntime,
  params: { host?: string; machine?: string; log?: (message: string) => void } = {},
): void {
  runtime.resolver.setFacts({
    bindIsLoopbackOnly: isLoopbackHost(params.host?.trim() || '127.0.0.1'),
    trustProxyHeaders: shouldTrustProxyHeaders(runtime.store.env),
    machine: params.machine ?? os.hostname().replace(/\.local$/u, ''),
  });
}

export function startCredentialFreshnessPolling(runtime: GatewayAuthRuntime): () => void {
  const timer = setInterval(() => {
    try {
      runtime.store.ensureFresh();
      runtime.onAuthenticationPoll?.();
    } catch (err) {
      // A failed load leaves the last-known-good projection and freshness stamp intact,
      // so the next interval can retry after the store is repaired.
      console.error(`[auth] credential freshness polling failed: ${(err as Error).message}`);
    }
  }, 2_000);
  timer.unref();
  return () => clearInterval(timer);
}

export function latchActivationForExposure(
  runtime: GatewayAuthRuntime,
  host: string | undefined,
): boolean {
  const nonLoopbackBind = !isLoopbackHost(host?.trim() || '0.0.0.0');
  if (!nonLoopbackBind && !shouldTrustProxyHeaders(runtime.store.env)) return false;
  return runtime.writer.latchActivation();
}

export function assertGatewayBindAllowed(params: {
  auth: ResolvedGatewayAuth;
  host?: string;
  port: number;
}): void {
  if (params.auth.mode !== 'none') return;
  const host = params.host?.trim();
  if (host && isLoopbackHost(host)) return;
  if (host && !isLoopbackHost(host)) {
    throw new Error(
      `Refusing to bind unauthenticated gateway to ${host}:${params.port}; issue an admin credential offline, or explicitly bind to 127.0.0.1 for local-only dev`,
    );
  }
  if (process.env.FARMSLOT_GATEWAY_ALLOW_UNAUTHENTICATED_ANY_HOST === '1') return;
  throw new Error(
    `Refusing to bind unauthenticated gateway to all interfaces on port ${params.port}; set GATEWAY_HOST=127.0.0.1 for local-only dev, issue an admin credential offline for remote access, or set FARMSLOT_GATEWAY_ALLOW_UNAUTHENTICATED_ANY_HOST=1 for explicit insecure dev`,
  );
}

export async function authenticateGatewayClient(params: {
  runtime: GatewayAuthRuntime;
  connectParams: GatewayAuthConnectParams;
  clientIp: string;
}): Promise<GatewayAuthResult> {
  const { limiter } = params.runtime;
  // A loopback client (the local browser or hosted Command Center connecting to
  // ws://localhost) already implies same-machine trust — a local process can read the
  // token file anyway. Rate-limiting it just locks out a *valid* token for the window
  // after a few stale-token retries share the 127.0.0.1 bucket, so exempt it.
  //
  // Only exempt when we are NOT trusting proxy headers: without proxy trust, clientIp
  // is the real socket peer (unspoofable), so a loopback IP is a genuine local client.
  // With proxy trust on there is a reverse proxy in front, clientIp comes from
  // X-Forwarded-For and a remote client could forge 127.0.0.1 — never exempt then, so
  // brute-force protection stays on for remote callers.
  const rateLimitApplies = authRateLimitApplies(params.runtime, params.clientIp);
  if (rateLimitApplies) {
    const rateLimited = limiter.check(params.clientIp);
    if (rateLimited) return rateLimited;
  }

  if (
    params.runtime.resolver.isSoloMode() &&
    !params.connectParams.token &&
    !params.connectParams.password
  ) {
    limiter.reset(params.clientIp);
    const resolution = params.runtime.resolver.resolveSessionPrincipal({
      authenticated: true,
      clientKind: params.connectParams.clientKind,
    });
    return resolution.ok
      ? { ok: true, mode: 'none', principal: resolution.principal }
      : { ok: false, reason: resolution.reason };
  }

  const presented = params.connectParams.token;
  if (params.connectParams.password) return { ok: false, reason: 'credential_mismatch' };
  if (!presented) return { ok: false, reason: 'token_missing' };
  // Count the attempt as failed in the turn that admitted it, so attempts still verifying count
  // against the limit; a success clears the bucket.
  if (rateLimitApplies) limiter.recordFailure(params.clientIp);
  const resolution = await params.runtime.resolver.resolveSecret(presented, 'token');
  if (!resolution.ok) {
    return {
      ok: false,
      reason:
        resolution.reason === 'person_session_required' || resolution.reason === 'session_ended'
          ? resolution.reason
          : 'credential_mismatch',
    };
  }
  limiter.reset(params.clientIp);
  return {
    ok: true,
    mode: 'token',
    authentication: resolution.authentication,
    principal: resolution.principal,
  };
}

// A loopback client IP, tolerant of the IPv4-mapped IPv6 form Node reports
// (e.g. ::ffff:127.0.0.1) in addition to 127.x / ::1 / localhost.
export function authRateLimitApplies(runtime: GatewayAuthRuntime, clientIp: string): boolean {
  return shouldTrustProxyHeaders(runtime.store.env) || !isLoopbackClientIp(clientIp);
}

function isLoopbackClientIp(ip: string): boolean {
  return isLoopbackHost(
    ip
      .trim()
      .toLowerCase()
      .replace(/^::ffff:/, ''),
  );
}

export function requireAuthenticatedSession(
  runtime: GatewayAuthRuntime,
  session: GatewayAuthSession,
): void {
  if (!session.authenticated) throw new GatewayAuthError('Authentication required');
  const resolution = runtime.resolver.resolveSessionPrincipal(session);
  if (!resolution.ok) throw new GatewayAuthError('Authentication required');
}

export function requireNodeSession(runtime: GatewayAuthRuntime, session: GatewayAuthSession): void {
  requireAuthenticatedSession(runtime, session);
  const resolution = runtime.resolver.resolveSessionPrincipal(session);
  if (!resolution.ok || resolution.principal.subject.type !== 'node') {
    throw new GatewayAuthError('Node client authentication required', 'AUTH_FORBIDDEN');
  }
}

export async function authorizeHttpRequest(params: {
  runtime: GatewayAuthRuntime;
  req: IncomingMessage;
  res: ServerResponse;
  resource: GatewayHttpResource;
  headerOnly?: boolean;
}): Promise<boolean> {
  try {
    if (params.runtime.resolver.isSoloMode()) return true;
    const credential = getHttpCredential(params.req, params.headerOnly);
    const result = await authenticateGatewayClient({
      runtime: params.runtime,
      connectParams: {
        clientKind: 'companion',
        ...(credential?.transport === 'token' ? { token: credential.value } : {}),
      },
      clientIp: resolveRequestIp(params.req, params.runtime.store.env),
    });
    if (result.ok) {
      authorizeGatewayHttp(
        params.runtime,
        {
          authenticated: true,
          clientKind: 'companion',
          authentication: result.authentication,
        },
        params.resource,
      );
      return true;
    }
    sendAuthFailure(params.res, result);
    return false;
  } catch (error) {
    if (error instanceof GatewayMethodError) {
      params.res.writeHead(403, { 'Content-Type': 'application/json' });
      params.res.end(
        JSON.stringify({
          error: 'Forbidden',
          message: error.message,
          ...(error.userAction ? { userAction: error.userAction } : {}),
        }),
      );
      return false;
    }
    console.error(`[http/auth] error: ${(error as Error).message}`);
    params.res.writeHead(500, { 'Content-Type': 'application/json' });
    params.res.end(JSON.stringify({ error: 'Internal error' }));
    return false;
  }
}

function isDirectTlsRequest(req: IncomingMessage): boolean {
  return 'encrypted' in req.socket && req.socket.encrypted === true;
}

/**
 * Only a plaintext connection from a loopback peer (e.g. tailscale serve or a local TLS proxy) is
 * trusted for password transport header verification when proxy-header trust is enabled. Direct
 * TLS connections and non-loopback peers must never have their X-Forwarded-Proto trusted for
 * password transport.
 */
function isTrustedPasswordProxyPeer(
  req: IncomingMessage,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    shouldTrustProxyHeaders(env) &&
    !isDirectTlsRequest(req) &&
    isLoopbackClientIp(req.socket.remoteAddress ?? '')
  );
}

/**
 * For per-client IP resolution (rate limiting), trust X-Forwarded-For from plaintext loopback
 * reverse proxies and from explicitly allowlisted proxy peers configured via
 * `FARMSLOT_GATEWAY_TRUSTED_PROXY_PEERS` (including allowlisted TLS/HTTPS ingress proxies).
 */
function isTrustedClientIpProxyPeer(
  req: IncomingMessage,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!shouldTrustProxyHeaders(env)) return false;
  const remoteAddress = req.socket.remoteAddress ?? '';
  if (isConfiguredTrustedProxyPeer(remoteAddress, env)) return true;
  return !isDirectTlsRequest(req) && isLoopbackClientIp(remoteAddress);
}

const PROXY_FORWARDING_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-proto',
  'x-forwarded-host',
  'x-forwarded-port',
  'x-real-ip',
  'via',
] as const;

function hasProxyForwardingHeaders(req: IncomingMessage): boolean {
  return PROXY_FORWARDING_HEADERS.some((name) => {
    const value = req.headers[name];
    if (Array.isArray(value)) return value.some((entry) => entry.trim().length > 0);
    return typeof value === 'string' && value.trim().length > 0;
  });
}

function hasProtectedForwardedProto(req: IncomingMessage): boolean {
  const xfp = req.headers['x-forwarded-proto'];
  const xfpParts = (Array.isArray(xfp) ? xfp.join(',') : (xfp ?? ''))
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  if (xfpParts.length > 0) {
    return xfpParts.every((proto) => proto === 'https' || proto === 'wss');
  }
  const forwarded = req.headers.forwarded;
  const forwardedEntries = (Array.isArray(forwarded) ? forwarded.join(',') : (forwarded ?? ''))
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (forwardedEntries.length === 0) return false;
  return forwardedEntries.every((entry) => {
    const match = /(?:^|;)\s*proto\s*=\s*"?([a-z0-9+.-]+)"?(?:\s*;|$)/iu.exec(entry);
    const proto = match?.[1]?.toLowerCase();
    return proto === 'https' || proto === 'wss';
  });
}

/**
 * Whether a password presented on this request was protected in transit: direct TLS from a client
 * (not an allowlisted proxy), a trusted proxy (plaintext loopback or allowlisted TLS ingress)
 * reporting an https/wss client-facing hop, or a direct loopback peer without forwarding metadata.
 * A peer address cannot prove a tunnel, TLS on a known proxy-to-gateway hop does not prove the
 * client-to-proxy hop used TLS, and a loopback request carrying proxy forwarding headers without
 * trusted-proxy verification may have crossed an unencrypted client-to-proxy hop.
 */
export function requestProtectsPassword(
  req: IncomingMessage,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const remoteAddress = req.socket.remoteAddress ?? '';
  const isTls = isDirectTlsRequest(req);
  const isKnownTlsProxy =
    isTls && shouldTrustProxyHeaders(env) && isConfiguredTrustedProxyPeer(remoteAddress, env);
  if (isTls && !isKnownTlsProxy) return true;
  if (shouldTrustProxyHeaders(env)) {
    if (!isKnownTlsProxy && !isTrustedPasswordProxyPeer(req, env)) return false;
    return hasProtectedForwardedProto(req);
  }
  if (hasProxyForwardingHeaders(req)) return false;
  return passwordProtectedHost(remoteAddress);
}

/**
 * Actionable password-transport refusal copy. When reverse-proxy header trust is enabled, direct
 * `ws://localhost` requests fail closed without `X-Forwarded-Proto: https`, so tell the operator
 * to connect through their configured `wss://` proxy URL (or use a pairing code / token).
 */
export function passwordTransportRefusalMessage(env: NodeJS.ProcessEnv = process.env): string {
  if (shouldTrustProxyHeaders(env)) {
    return 'Password sign-in through a trusted reverse proxy requires the HTTPS/wss:// proxy URL (with X-Forwarded-Proto: https); direct ws://localhost is refused while FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS=1. Connect via your wss:// URL, or use a pairing code or token.';
  }
  return passwordTransportMessage();
}

export function resolveRequestIp(
  req: IncomingMessage,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const socketAddress = req.socket.remoteAddress || 'unknown';
  if (!isTrustedClientIpProxyPeer(req, env)) return socketAddress;

  // Behind a trusted loopback reverse proxy, the proxy appends the verified remote peer to the
  // right of X-Forwarded-For; leftmost entries can be spoofed by the caller.
  const forwarded = req.headers['x-forwarded-for'];
  const raw = Array.isArray(forwarded) ? forwarded.join(',') : (forwarded ?? '');
  const parts = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const candidate = parts.at(-1)?.replace(/^\[|\]$/gu, '');
  if (candidate && isIP(candidate) !== 0) {
    return candidate;
  }
  return socketAddress;
}

export function sanitizeAuthFailureReason(reason: string | undefined): string {
  if (!reason) return 'unauthorized';
  if (reason.includes('mismatch')) return 'credential_mismatch';
  if (reason.includes('missing')) return reason;
  return reason;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function getHttpCredential(
  req: IncomingMessage,
  headerOnly = false,
): { value: string; transport: 'token' } | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    if (auth.startsWith(AUTH_HEADER_PREFIX)) {
      const value = nonEmpty(auth.slice(AUTH_HEADER_PREFIX.length));
      return value ? { value, transport: 'token' } : undefined;
    }
    return undefined;
  }
  if (headerOnly) return undefined;
  const queryToken = getQueryCredential(req.url, 'token');
  if (queryToken) return { value: queryToken, transport: 'token' };
  const cookieToken = getCookieValue(req.headers.cookie, HTTP_AUTH_COOKIE);
  return cookieToken ? { value: cookieToken, transport: 'token' } : undefined;
}

// Query-string credentials exist only for header-incapable resources. The
// token parameter presents an issued or paired credential.
// Query secrets are intrinsically more exposed than headers, so the gateway must
// never log raw req.url and fetch-capable clients keep credentials in headers.
function getQueryCredential(
  url: string | undefined,
  name: 'token' | 'password',
): string | undefined {
  if (!url) return undefined;
  const queryStart = url.indexOf('?');
  if (queryStart < 0) return undefined;
  const hashStart = url.indexOf('#', queryStart);
  const query = url.slice(queryStart + 1, hashStart >= 0 ? hashStart : undefined);
  const params = new URLSearchParams(query);
  return nonEmpty(params.get(name) ?? undefined);
}

function getCookieValue(
  cookieHeader: string | string[] | undefined,
  name: string,
): string | undefined {
  const rawCookieHeader = Array.isArray(cookieHeader) ? cookieHeader.join(';') : cookieHeader;
  if (!rawCookieHeader) return undefined;
  const encodedName = encodeURIComponent(name);
  for (const part of rawCookieHeader.split(';')) {
    const trimmed = part.trim();
    const separator = trimmed.indexOf('=');
    if (separator <= 0) continue;
    const cookieName = trimmed.slice(0, separator);
    if (cookieName !== name && cookieName !== encodedName) continue;
    return nonEmpty(decodeCookieValue(trimmed.slice(separator + 1)));
  }
  return undefined;
}

function decodeCookieValue(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch (error) {
    if (error instanceof URIError) {
      return value;
    }
    throw error;
  }
}

function sendAuthFailure(res: ServerResponse, result: GatewayAuthResult): void {
  const status = result.rateLimited ? 429 : 401;
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'WWW-Authenticate': 'Bearer realm="farmslot-gateway"',
    ...(result.retryAfterMs
      ? { 'Retry-After': String(Math.ceil(result.retryAfterMs / 1000)) }
      : {}),
  });
  res.end(
    JSON.stringify({
      error: result.rateLimited ? 'Rate limited' : 'Authentication required',
      reason: sanitizeAuthFailureReason(result.reason),
    }),
  );
}
