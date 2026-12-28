import { parsePersonSessionToken, type PersonSessionClient } from '@farmslot/protocol';

import { getDesktopConnection, isDesktopClient } from './desktop-connection.js';

export interface BrowserLocationLike {
  host: string;
  protocol: string;
  hash?: string;
}

export interface HostedGatewayCandidate {
  url: string;
  label?: string;
}

export interface HostedGatewayConnection {
  urls: string[];
  code?: string;
  token?: string;
  password?: string;
}

export type GatewayConnectionSource = 'configured' | 'hosted' | 'stored' | 'implicit';

export const GATEWAY_URL_STORAGE_KEY = 'farmslot.gateway.url';
export const GATEWAY_CANDIDATES_STORAGE_KEY = 'farmslot.gateway.candidates';
export const GATEWAY_SESSION_EXPIRY_STORAGE_KEY = 'farmslot.gateway.session-expires-at';
export const GATEWAY_SIGNED_OUT_STORAGE_KEY = 'farmslot.gateway.signed-out';
export const GATEWAY_TOKEN_STORAGE_KEY = 'farmslot.gateway.token';
export const GATEWAY_PASSWORD_STORAGE_KEY = 'farmslot.gateway.password';
export const GATEWAY_SOURCE_STORAGE_KEY = 'farmslot.gateway.source';

interface HostedGatewayPayload {
  v?: number;
  code?: string;
  url?: string;
  gatewayUrl?: string;
  gateways?: Array<string | HostedGatewayCandidate>;
  token?: string;
  password?: string;
}

export function resolveGatewayWebSocketUrl(
  configuredUrl: string | undefined,
  currentLocation: BrowserLocationLike,
  devGatewayPort?: string,
): string {
  return resolveGatewayWebSocketUrls(
    configuredUrl,
    currentLocation,
    undefined,
    undefined,
    devGatewayPort,
  )[0];
}

export function resolveGatewayWebSocketUrls(
  configuredUrl: string | undefined,
  currentLocation: BrowserLocationLike,
  storedCandidates?: string | null,
  storedGatewayUrl?: string | null,
  devGatewayPort?: string,
): string[] {
  const trimmedUrl = configuredUrl?.trim();
  if (trimmedUrl) {
    const normalized = normalizeGatewayWebSocketUrl(trimmedUrl);
    return [devGatewayPort ? alignLoopbackGatewayHost(normalized, currentLocation) : normalized];
  }

  const hosted = parseHostedGatewayConnection(currentLocation.hash ?? '');
  if (hosted.urls.length > 0) return hosted.urls;

  const stored = [
    ...parseStoredGatewayUrl(storedGatewayUrl),
    ...parseStoredGatewayCandidates(storedCandidates),
  ];
  if (stored.length > 0) return [...new Set(stored)];

  return [defaultGatewayWebSocketUrl(currentLocation, devGatewayPort)];
}

/**
 * The gateway serves the Command Center bundle at its origin root (Vite base `/`), so the
 * implicit same-origin `/ws` exists only there and on the dev server. A production bundle
 * built for a sub-path (`FARMSLOT_CC_BASE=/cc/`, the hosted farmslot.io/cc site) sits on a
 * static host without `/ws`: with no configured, linked, or saved gateway it must not dial.
 */
export function canDialImplicitGateway(baseUrl: string | undefined, dev: boolean): boolean {
  return dev || (baseUrl ?? '/') === '/';
}

export function resolveGatewayConnectionSource(
  configuredUrl: string | undefined,
  currentLocation: BrowserLocationLike,
  storedCandidates?: string | null,
  storedGatewayUrl?: string | null,
  storedSource?: string | null,
  devGatewayPort?: string,
): GatewayConnectionSource {
  if (configuredUrl?.trim()) return 'configured';
  if (parseHostedGatewayConnection(currentLocation.hash ?? '').urls.length > 0) return 'hosted';

  const implicit = defaultGatewayWebSocketUrl(currentLocation, devGatewayPort);
  const stored = [
    ...parseStoredGatewayCandidates(storedCandidates),
    ...parseStoredGatewayUrl(storedGatewayUrl),
  ];
  if (storedSource === 'stored' && stored.length > 0) return 'stored';
  return stored.some((url) => url !== implicit) ? 'stored' : 'implicit';
}

export function parseHostedGatewayConnection(hash: string): HostedGatewayConnection {
  const encoded = findHashParam(hash, 'connect')?.trim();
  if (!encoded) return { urls: [] };
  try {
    const decoded = decodeBase64UrlJson(encoded);
    const payload = JSON.parse(decoded) as HostedGatewayPayload;
    const urls = normalizePayloadUrls(payload);
    return {
      urls,
      ...(typeof payload.code === 'string' && payload.code.trim()
        ? { code: payload.code.trim() }
        : {}),
      ...(payload.token?.trim() ? { token: payload.token.trim() } : {}),
      // Never accept person passwords from URL connect links; prompt on the selected gateway instead.
    };
  } catch {
    // The hosted URL fragment is user-pasteable and may be stale/corrupt; fall back to normal discovery.
    return { urls: [] };
  }
}

export function normalizeGatewayWebSocketUrl(url: string): string {
  const parsed = new URL(url.trim());
  if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
  if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error(`Gateway URL must start with ws://, wss://, http://, or https://: ${url}`);
  }
  if (parsed.pathname === '/' || parsed.pathname === '') parsed.pathname = '/ws';
  return parsed.toString();
}

/**
 * From an HTTPS page the browser blocks every insecure ws:// connection as mixed content.
 * Chrome 150 removed the previous localhost/127.0.0.1 exemption, so a ws:// candidate can
 * never connect from an https origin regardless of host — attempting it only produces a
 * Mixed Content error and a dead retry. (wss:// is always fine; from an http origin nothing
 * is blocked.)
 */
export function isInsecureWebSocketBlocked(
  wsUrl: string,
  currentLocation: BrowserLocationLike,
): boolean {
  if (currentLocation.protocol !== 'https:') return false;
  let parsed: URL;
  try {
    parsed = new URL(wsUrl);
  } catch {
    return false;
  }
  return parsed.protocol === 'ws:';
}

/**
 * Split gateway candidates into those the browser can actually reach from the current page
 * and those it will refuse as mixed content. When every candidate is blocked (the common
 * "hosted https CC → local ws:// gateway" case), the caller surfaces a first-class
 * explanation rather than spinning through a doomed reconnect loop.
 */
export function filterConnectableGatewayUrls(
  urls: string[],
  currentLocation: BrowserLocationLike,
): { connectable: string[]; blocked: string[] } {
  const connectable: string[] = [];
  const blocked: string[] = [];
  for (const url of urls) {
    if (isInsecureWebSocketBlocked(url, currentLocation)) blocked.push(url);
    else connectable.push(url);
  }
  return { connectable, blocked };
}

export function gatewayWebSocketToHttpOrigin(wsUrl: string): string {
  const parsed = new URL(wsUrl);
  if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
  if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
  parsed.pathname = '';
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString().replace(/\/$/, '');
}

let memoryAuth: {
  origin: string;
  auth: { token?: string; password?: string };
  person?: PersonSessionClient;
} | null = null;

export function setGatewayMemoryAuth(
  auth: { token?: string; password?: string },
  url: string,
  person?: PersonSessionClient,
): void {
  memoryAuth = { origin: gatewayWebSocketToHttpOrigin(url), auth, person };
}

export function clearGatewayMemoryAuth(): void {
  memoryAuth = null;
}

export function readGatewayAuth(): { token?: string; password?: string } {
  const desktop = getDesktopConnection();
  const selected =
    desktop?.url ??
    (typeof localStorage === 'undefined' ? null : localStorage.getItem(GATEWAY_URL_STORAGE_KEY));
  if (memoryAuth && (!selected || gatewayWebSocketToHttpOrigin(selected) === memoryAuth.origin))
    return memoryAuth.auth;
  return readStoredGatewayAuth();
}

/** Unverified legacy credentials are read only for the authentication handshake. */
export function readStoredGatewayAuth(): { token?: string; password?: string } {
  if (isDesktopClient()) {
    const connection = getDesktopConnection();
    return { token: connection?.token, password: connection?.password };
  }
  if (typeof localStorage === 'undefined') return {};
  return {
    token: localStorage.getItem(GATEWAY_TOKEN_STORAGE_KEY) ?? undefined,
    password: localStorage.getItem(GATEWAY_PASSWORD_STORAGE_KEY) ?? undefined,
  };
}

export function withGatewayHttpAccess<T>(
  operation: (auth: { token?: string; password?: string }) => Promise<T>,
): Promise<T> {
  const auth = readGatewayAuth();
  return memoryAuth?.person && auth === memoryAuth.auth
    ? memoryAuth.person.withAccess((token) => operation({ token }))
    : operation(auth);
}

export function persistGatewayAuthForHttp(auth: { token?: string; password?: string }): void {
  if (isDesktopClient() || typeof localStorage === 'undefined') return;

  const token = auth.token?.trim();
  const password = auth.password?.trim();
  if (token && parsePersonSessionToken(token, 'fsa'))
    throw new Error('Access tokens must stay in memory.');
  if (token) {
    localStorage.setItem(GATEWAY_TOKEN_STORAGE_KEY, token);
    localStorage.removeItem(GATEWAY_PASSWORD_STORAGE_KEY);
    return;
  }
  if (password) {
    localStorage.setItem(GATEWAY_PASSWORD_STORAGE_KEY, password);
    localStorage.removeItem(GATEWAY_TOKEN_STORAGE_KEY);
  }
}

export function replaceStoredGatewayAuthForHttp(auth: { token?: string; password?: string }): void {
  if (isDesktopClient() || typeof localStorage === 'undefined') return;

  localStorage.removeItem(GATEWAY_TOKEN_STORAGE_KEY);
  localStorage.removeItem(GATEWAY_PASSWORD_STORAGE_KEY);
  persistGatewayAuthForHttp(auth);
}

function pageHostname(host: string): string {
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end === -1 ? host : host.slice(1, end);
  }
  const colon = host.lastIndexOf(':');
  if (colon > 0 && /^\d+$/.test(host.slice(colon + 1))) return host.slice(0, colon);
  return host;
}

export function isLoopbackHostname(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return name === 'localhost' || name === '::1' || name.startsWith('127.');
}

/** A dev server's loopback gateway is the machine serving the page, not the browser's. */
function alignLoopbackGatewayHost(url: string, page: BrowserLocationLike): string {
  const pageHost = pageHostname(page.host);
  if (!pageHost || isLoopbackHostname(pageHost)) return url;
  const parsed = new URL(url);
  if (!isLoopbackHostname(parsed.hostname)) return url;
  parsed.hostname = pageHost;
  return parsed.toString();
}

function defaultGatewayWebSocketUrl(
  currentLocation: BrowserLocationLike,
  devGatewayPort?: string,
): string {
  const protocol = currentLocation.protocol === 'https:' ? 'wss:' : 'ws:';
  const port = devGatewayPort?.trim() ?? '';
  if (/^\d+$/.test(port)) {
    const name = pageHostname(currentLocation.host);
    const host = name.includes(':') ? `[${name}]` : name;
    return `${protocol}//${host}:${port}/ws`;
  }
  return `${protocol}//${currentLocation.host}/ws`;
}

function normalizePayloadUrls(payload: HostedGatewayPayload): string[] {
  const raw: string[] = [];
  if (payload.gatewayUrl) raw.push(payload.gatewayUrl);
  if (payload.url) raw.push(payload.url);
  for (const entry of payload.gateways ?? []) {
    raw.push(typeof entry === 'string' ? entry : entry.url);
  }
  return [...new Set(raw.map((url) => normalizeGatewayWebSocketUrl(url)))];
}

function parseStoredGatewayUrl(value: string | null | undefined): string[] {
  if (!value?.trim()) return [];
  try {
    return [normalizeGatewayWebSocketUrl(value)];
  } catch {
    // Stored URLs are cache-only; bad localStorage should not break page load.
    return [];
  }
}

function parseStoredGatewayCandidates(value: string | null | undefined): string[] {
  if (!value?.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === 'string')
      .map(normalizeGatewayWebSocketUrl);
  } catch {
    // Stored candidates are cache-only; bad localStorage should not break page load.
    return [];
  }
}

function findHashParam(hash: string, name: string): string | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  const query = raw.includes('?') ? raw.slice(raw.indexOf('?') + 1) : raw;
  const params = new URLSearchParams(query);
  const direct = params.get(name);
  if (direct) return direct;
  if (raw.startsWith(`${name}=`)) return new URLSearchParams(raw).get(name);
  return null;
}

function decodeBase64UrlJson(value: string): string {
  const padded = value
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .padEnd(Math.ceil(value.length / 4) * 4, '=');
  if (typeof atob === 'function') return decodeURIComponent(escape(atob(padded)));
  return Buffer.from(padded, 'base64').toString('utf8');
}
