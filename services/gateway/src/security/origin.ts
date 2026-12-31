import type { IncomingMessage, ServerResponse } from 'node:http';

import { explicitDevHosts } from '@farmslot/protocol/explicit-dev-host';
import { isLoopbackHost } from '@farmslot/protocol/node/loopback-host';

const EXTRA_ORIGINS_ENV = 'FARMSLOT_GATEWAY_ALLOWED_ORIGINS';
const UI_ALLOWED_HOSTS_ENV = 'FARMSLOT_UI_ALLOWED_HOSTS';
const UI_PORT_ENV = 'VITE_PORT';
const DEV_UI_ORIGINS_ENV = 'FARMSLOT_DEV_UI_ORIGINS';
const HOSTED_ORIGINS = new Set(['https://farmslot.io', 'https://www.farmslot.io']);

export function isGatewayOriginAllowed(
  origin: string | undefined,
  hostHeader: string | undefined,
): boolean {
  if (!origin) return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    // Malformed Origin headers are not browser-valid, so fail closed.
    return false;
  }
  if (isLoopbackHost(parsed.hostname)) return spellsLoopbackHost(origin);
  if (HOSTED_ORIGINS.has(parsed.origin)) return true;
  if (hostHeader && parsed.host === hostHeader) return true;
  return configuredOrigins().has(parsed.origin);
}

const SAFE_CSP_HOSTNAME_RE = /^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])$/iu;

/**
 * CSP `frame-ancestors` source list matching the gateway's allowlisted Command Center
 * origins (same-origin, hosted farmslot.io, loopback Desktop/dev, and explicit env origins).
 */
export function allowedGatewayFrameAncestors(): string[] {
  const sources = new Set<string>([
    "'self'",
    ...HOSTED_ORIGINS,
    'http://127.0.0.1:*',
    'https://127.0.0.1:*',
    'http://localhost:*',
    'https://localhost:*',
    'http://[::1]:*',
    'https://[::1]:*',
  ]);
  for (const raw of configuredOrigins()) {
    try {
      const parsed = new URL(raw);
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        !parsed.username &&
        !parsed.password &&
        SAFE_CSP_HOSTNAME_RE.test(parsed.hostname)
      ) {
        sources.add(parsed.origin);
      }
    } catch {
      // Ignore malformed configured origins; never inject raw text into CSP headers.
    }
  }
  return [...sources];
}

/**
 * True for pages whose requests may carry the browser's own credentials. Any other loopback page
 * is just another local app: it may call the gateway, but only with a token it holds itself.
 */
function isCredentialedOrigin(origin: string, hostHeader: string | undefined): boolean {
  const parsed = new URL(origin);
  if (HOSTED_ORIGINS.has(parsed.origin) || configuredOrigins().has(parsed.origin)) return true;
  if (hostHeader && parsed.host === hostHeader) return true;
  return isLoopbackHost(parsed.hostname) && parsed.port !== '' && parsed.port === devUiPort();
}

/** A page's image, script or `no-cors` fetch states no Origin, only that it is another site's. */
function isForeignSubresource(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site !== 'same-site' && site !== 'cross-site') return false;
  return req.headers['sec-fetch-mode'] !== 'navigate';
}

export function applyGatewayCors(req: IncomingMessage, res: ServerResponse): boolean {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  if (!isGatewayOriginAllowed(origin, req.headers.host)) return false;
  const credentialed = origin
    ? isCredentialedOrigin(origin, req.headers.host)
    : !isForeignSubresource(req);
  // Cookies ignore ports, so the browser attaches the gateway's cookie for every localhost page.
  if (!credentialed) delete req.headers.cookie;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    if (credentialed) res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, DPoP');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'Retry-After');
    // Key-bound sign-in adds a header, so every one of its requests is preflighted.
    if (req.method === 'OPTIONS') res.setHeader('Access-Control-Max-Age', '600');
  }
  return true;
}

const ORIGIN_HOST_RE = /^[a-z][a-z0-9+.-]*:\/\/(\[[^\]]*\]|[^:/?#]*)/iu;

/**
 * The host as the header spells it must be loopback too: `URL` rewrites odd IPv4 spellings
 * (`0177.0.0.1`, `127.0.0.1.`) to `127.0.0.1`, and no browser sends those.
 */
function spellsLoopbackHost(origin: string): boolean {
  return isLoopbackHost(ORIGIN_HOST_RE.exec(origin)?.[1] ?? '');
}

function configuredOrigins(): Set<string> {
  return new Set([...splitCsv(process.env[EXTRA_ORIGINS_ENV]), ...devLanPageOrigins()]);
}

/** Port of the dev stack's Command Center page, or undefined outside the dev stack. */
function devUiPort(): string | undefined {
  // An installed gateway does not set this flag, so inherited UI hosts do not
  // open it. scripts/dev.sh sets the flag for the dev stack and does not export NODE_ENV.
  if (process.env[DEV_UI_ORIGINS_ENV] !== '1') return undefined;
  const port = process.env[UI_PORT_ENV]?.trim() ?? '';
  return /^\d+$/.test(port) ? port : undefined;
}

/** Dev page origins for hosts the operator already listed. Other ports and hosts stay out. */
function devLanPageOrigins(): string[] {
  const port = devUiPort();
  if (!port) return [];
  return explicitDevHosts(process.env[UI_ALLOWED_HOSTS_ENV]).map(
    (host) => `http://${host}:${port}`,
  );
}

function splitCsv(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}
