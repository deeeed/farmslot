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
  if (HOSTED_ORIGINS.has(parsed.origin)) return true;
  if (isLocalDevOrigin(origin, parsed)) return true;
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

export function applyGatewayCors(req: IncomingMessage, res: ServerResponse): boolean {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  if (!isGatewayOriginAllowed(origin, req.headers.host)) return false;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
  return true;
}

const ORIGIN_HOST_RE = /^[a-z][a-z0-9+.-]*:\/\/(\[[^\]]*\]|[^:/?#]*)/iu;

/**
 * The host as the header spells it must be loopback too: `URL` rewrites odd IPv4 spellings
 * (`0177.0.0.1`, `127.0.0.1.`) to `127.0.0.1`, and no browser sends those.
 */
function isLocalDevOrigin(origin: string, parsed: URL): boolean {
  const spelled = ORIGIN_HOST_RE.exec(origin)?.[1] ?? '';
  return isLoopbackHost(parsed.hostname) && isLoopbackHost(spelled);
}

function configuredOrigins(): Set<string> {
  return new Set([...splitCsv(process.env[EXTRA_ORIGINS_ENV]), ...devLanPageOrigins()]);
}

/** Dev page origins for hosts the operator already listed. Other ports and hosts stay out. */
function devLanPageOrigins(): string[] {
  // An installed gateway does not set this flag, so inherited UI hosts do not
  // open it. scripts/dev.sh sets the flag for the dev stack and does not export NODE_ENV.
  if (process.env[DEV_UI_ORIGINS_ENV] !== '1') return [];
  const port = process.env[UI_PORT_ENV]?.trim() ?? '';
  if (!/^\d+$/.test(port)) return [];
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
