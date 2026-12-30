import { parsePersonSessionToken } from '@farmslot/protocol';

import { getDesktopConnection } from '../desktop-connection.js';
import {
  GATEWAY_URL_STORAGE_KEY,
  gatewayWebSocketToHttpOrigin,
  isLoopbackHostname,
  readGatewayAuth,
  withGatewayHttpAccess,
} from '../gateway-url.js';

export interface GatewayOriginLocation {
  protocol: string;
  hostname: string;
}

/** Browser page context for shaping gateway HTTP URLs (Vite proxy vs hosted /cc). */
export interface GatewayHttpLocation {
  href: string;
  origin: string;
  pathname: string;
}

export function gatewayHttpOrigin(locationLike = currentLocation()): string {
  const desktop = getDesktopConnection();
  if (desktop) return gatewayWebSocketToHttpOrigin(desktop.url);
  const stored =
    typeof localStorage !== 'undefined' ? localStorage.getItem(GATEWAY_URL_STORAGE_KEY) : null;
  if (stored) {
    try {
      return gatewayWebSocketToHttpOrigin(stored);
    } catch {
      // Stored gateway URLs are user-editable; ignore malformed values and use the local default.
    }
  }
  // Browser dashboard: WS defaults to same host (/ws via Vite proxy). Keep HTTP on that
  // origin instead of guessing :7777 — dev often runs gateway on another port (7801).
  if (typeof window !== 'undefined') {
    return window.location.origin;
  }
  return `${locationLike.protocol}//${locationLike.hostname}:7777`;
}

/** Append gateway credentials to same-origin gateway API URLs (query token for img/fetch). */
export function gatewayApiUrl(path: string): string {
  const gatewayOrigin = gatewayHttpOrigin();
  const absolute = absoluteGatewayUrl(path, gatewayOrigin);
  const { token: credential, password: fallbackPassword } = readGatewayAuth();
  const hasQueryCredential =
    absolute.searchParams.has('token') || absolute.searchParams.has('password');
  if (
    absolute.origin === gatewayOrigin &&
    credential &&
    parsePersonSessionToken(credential, 'fsa')
  ) {
    absolute.searchParams.delete('token');
    absolute.searchParams.delete('password');
    return absolute.toString();
  }
  if (absolute.origin === gatewayOrigin && !hasQueryCredential) {
    if (credential) absolute.searchParams.set('token', credential);
    else if (fallbackPassword) absolute.searchParams.set('password', fallbackPassword);
  }
  return absolute.toString();
}

/** Authenticated gateway API URL — alias for gatewayApiUrl. */
export function gatewayAuthenticatedUrl(pathOrUrl: string): string {
  return gatewayApiUrl(pathOrUrl);
}

/** Authenticated URL for img/video/href — same-origin /api proxy in local dev, absolute on hosted /cc. */
export function gatewayResourceUrl(pathOrUrl: string): string {
  return gatewayProxiedFetchUrl(pathOrUrl);
}

export function readGatewayHttpLocation(): GatewayHttpLocation | null {
  if (typeof window === 'undefined') return null;
  return {
    href: window.location.href,
    origin: window.location.origin,
    pathname: window.location.pathname,
  };
}

interface ImportMetaWithEnv extends ImportMeta {
  env?: { PROD?: boolean; VITE_FARMSLOT_DEV_GATEWAY_PORT?: string };
}

/**
 * Whether `/api` on this page's origin is answered by `gatewayOrigin`: the gateway that serves the
 * page, or the one the dev server proxies to. For any other gateway a same-origin path would hand
 * that gateway's credential to this one.
 */
export function pageServesGateway(
  pageOrigin: string,
  gatewayOrigin: string,
  env = (import.meta as ImportMetaWithEnv).env,
): boolean {
  const page = new URL(pageOrigin);
  const gateway = new URL(gatewayOrigin);
  if (page.origin === gateway.origin) return true;
  const sameMachine =
    page.hostname === gateway.hostname ||
    (isLoopbackHostname(page.hostname) && isLoopbackHostname(gateway.hostname));
  if (!sameMachine) return false;
  if (env?.PROD) return page.protocol === gateway.protocol && page.port === gateway.port;
  return gateway.port === (env?.VITE_FARMSLOT_DEV_GATEWAY_PORT || '7777');
}

/**
 * Strip a gateway absolute URL to a same-origin path so dev-mode requests go through
 * Vite's /api proxy. Hosted /cc/ and a gateway other than the page's own keep the full URL.
 */
export function sameOriginGatewayHttpUrl(
  url: string,
  locationLike: GatewayHttpLocation | null = readGatewayHttpLocation(),
  gatewayOrigin = gatewayHttpOrigin(),
): string {
  if (!locationLike) return url;
  const hostedCommandCenter =
    locationLike.pathname === '/cc' || locationLike.pathname.startsWith('/cc/');
  try {
    const parsed = new URL(url, locationLike.href);
    if (
      parsed.origin === locationLike.origin ||
      (parsed.origin === gatewayOrigin &&
        !hostedCommandCenter &&
        pageServesGateway(locationLike.origin, gatewayOrigin))
    ) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    return url;
  } catch {
    return url;
  }
}

/** Authenticated URL shaped for browser fetch() — dev proxy path or hosted absolute URL. */
export function gatewayProxiedFetchUrl(
  pathOrUrl: string,
  locationLike: GatewayHttpLocation | null = readGatewayHttpLocation(),
): string {
  return sameOriginGatewayHttpUrl(gatewayAuthenticatedUrl(pathOrUrl), locationLike);
}

/**
 * Runs `send` with the address and sign-in of a gateway /api/* endpoint. An address elsewhere gets
 * the headers as they are, without the gateway's credentials.
 */
export function withGatewayHttpRequest<T extends { status: number }>(
  pathOrUrl: string,
  initHeaders: HeadersInit | undefined,
  send: (url: string, headers: Headers) => Promise<T>,
  locationLike: GatewayHttpLocation | null = readGatewayHttpLocation(),
): Promise<T> {
  const gatewayOrigin = gatewayHttpOrigin();
  const absolute = absoluteGatewayUrl(pathOrUrl, gatewayOrigin);
  const url = sameOriginGatewayHttpUrl(absolute.toString(), locationLike, gatewayOrigin);
  if (absolute.origin !== gatewayOrigin) return send(url, new Headers(initHeaders));
  return withGatewayHttpAccess(async (auth) => {
    const headers = new Headers(initHeaders);
    if (!headers.has('Authorization')) {
      const token = auth.token?.trim();
      const password = auth.password?.trim();
      if (token) headers.set('Authorization', `Bearer ${token}`);
      else if (password) headers.set('Authorization', `Basic ${encodeBasicPassword(password)}`);
    }
    const response = await send(url, headers);
    if (response.status === 401 && auth.token && parsePersonSessionToken(auth.token, 'fsa')) {
      if (response instanceof Response) await response.body?.cancel();
      throw Object.assign(new Error('Device access has expired.'), { code: 'AUTH_SESSION_ENDED' });
    }
    return response;
  });
}

/** fetch() wrapper for gateway /api/* endpoints with auth + dev proxy shaping. */
export function gatewayHttpFetch(
  pathOrUrl: string,
  init?: RequestInit,
  locationLike: GatewayHttpLocation | null = readGatewayHttpLocation(),
): Promise<Response> {
  return withGatewayHttpRequest(
    pathOrUrl,
    init?.headers,
    (url, headers) => fetch(url, { ...init, headers }),
    locationLike,
  );
}

/** Mint a short-lived signed playback URL for header-incapable media tags (`<img>`/`<audio>`/`<video>`). */
export async function mintGatewayMediaGrantUrl(
  url: string,
  signal: AbortSignal,
  grantParam = 'mediaGrant',
): Promise<string> {
  const origin = gatewayHttpOrigin();
  const endpoint = new URL(url, origin);
  endpoint.searchParams.delete('token');
  endpoint.searchParams.delete('password');
  const response = await gatewayHttpFetch(endpoint.toString(), { method: 'POST', signal });
  if (!response.ok) {
    throw new Error(`Could not authorize workspace media (${response.status}).`);
  }
  const grant = (await response.json()) as { url?: string };
  signal.throwIfAborted();
  if (!grant.url) throw new Error('Gateway returned an invalid workspace media grant.');
  const playback = new URL(grant.url, endpoint);
  if (
    playback.origin !== endpoint.origin ||
    playback.pathname !== endpoint.pathname ||
    !playback.searchParams.has(grantParam)
  ) {
    throw new Error('Gateway returned an invalid workspace media URL.');
  }
  return sameOriginGatewayHttpUrl(playback.toString());
}

function absoluteGatewayUrl(pathOrUrl: string, gatewayOrigin: string): URL {
  return pathOrUrl.startsWith('http://') || pathOrUrl.startsWith('https://')
    ? new URL(pathOrUrl)
    : new URL(pathOrUrl, gatewayOrigin);
}

function encodeBasicPassword(password: string): string {
  const bytes = new TextEncoder().encode(`:${password}`);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function currentLocation(): GatewayOriginLocation {
  if (typeof window !== 'undefined') return window.location;
  return { protocol: 'http:', hostname: 'localhost' };
}
