import net from 'node:net';

import type { GatewayListener, GatewayListenInfo } from '@farmslot/protocol';

import { coveredTlsCertSans, type TlsCertCoverage } from './gateway-tls.js';

export type GatewayListenSnapshot = GatewayListenInfo;

const TRUST_PROXY_HEADERS_ENV = 'FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS';
const TRUSTED_PROXY_PEERS_ENV = 'FARMSLOT_GATEWAY_TRUSTED_PROXY_PEERS';
const warnedInvalidProxyPeerEntries = new Set<string>();

/** One spelling per address: lower case, shortest IPv6 form, IPv4-mapped IPv6 as IPv4. */
export function normalizePeerIp(value: string): string | null {
  const trimmed = value
    .trim()
    .replace(/^\[|\]$/gu, '')
    .toLowerCase();
  // Zone-qualified IPv6 addresses (e.g. `fe80::1%en0`) pass net.isIP() in Node but are not valid
  // WHATWG URL hosts and cannot be portably matched across interfaces; reject cleanly without throwing.
  if (!trimmed || trimmed.includes('%')) return null;
  const version = net.isIP(trimmed);
  if (version === 4) return trimmed;
  if (version !== 6) return null;
  let canonical: string;
  try {
    canonical = new URL(`http://[${trimmed}]`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(canonical);
  if (mappedHex) {
    const hi = Number.parseInt(mappedHex[1], 16);
    const lo = Number.parseInt(mappedHex[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return canonical;
}

/**
 * Comma-separated IP addresses of additional trusted reverse-proxy peers (e.g. a container bridge
 * or ingress proxy IP) used for client-IP resolution when `FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS=1`.
 * Unsupported or malformed entries (including zone-qualified IPv6 literals) are ignored with a
 * one-time warning rather than failing auth requests.
 */
export function configuredTrustedProxyPeers(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const raw = env[TRUSTED_PROXY_PEERS_ENV];
  if (!raw) return new Set();
  const peers = new Set<string>();
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const normalized = normalizePeerIp(trimmed);
    if (normalized) {
      peers.add(normalized);
    } else if (!warnedInvalidProxyPeerEntries.has(trimmed)) {
      warnedInvalidProxyPeerEntries.add(trimmed);
      console.warn(
        `[auth] ignoring unsupported ${TRUSTED_PROXY_PEERS_ENV} entry '${trimmed}' (expected plain IPv4 or IPv6 address without zone ID)`,
      );
    }
  }
  return peers;
}

export function isConfiguredTrustedProxyPeer(
  remoteAddress: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const normalized = normalizePeerIp(remoteAddress);
  if (!normalized) return false;
  return configuredTrustedProxyPeers(env).has(normalized);
}

let listenSnapshot: GatewayListenSnapshot | null = null;
// Served certs behind the TLS listener; SAN coverage is derived from them on every read.
let tlsCertCoverage: readonly TlsCertCoverage[] | null = null;

export function setGatewayListenAddress(host: string | undefined, port: number): void {
  const normalizedHost = normalizeListenHost(host);
  listenSnapshot = {
    host: normalizedHost,
    port,
    remotePairingAllowed: isRemoteGatewayListenAllowed(normalizedHost),
  };
}

/**
 * Records every socket of one transport, replacing what that transport had. The last one is the
 * configured bind: for ws:// it also names the snapshot's host, port and remote pairing, which
 * stays allowed while that socket waits for its address.
 */
export function setGatewayListeners(tls: boolean, listeners: readonly GatewayListener[]): void {
  if (!listenSnapshot) return;
  const others = (listenSnapshot.listeners ?? []).filter((listener) => listener.tls !== tls);
  const bind = listeners.at(-1);
  listenSnapshot = {
    ...listenSnapshot,
    ...(bind && !tls
      ? {
          host: bind.host,
          port: bind.port,
          remotePairingAllowed: isRemoteGatewayListenAllowed(bind.host),
        }
      : {}),
    listeners: tls ? [...others, ...listeners] : [...listeners, ...others],
  };
}

export function setGatewayTlsListenPort(
  port: number | undefined,
  certs?: readonly TlsCertCoverage[],
): void {
  if (!listenSnapshot) return;
  const { tlsPort: _removedPort, tlsCertSans: _removedSans, ...rest } = listenSnapshot;
  tlsCertCoverage = port === undefined ? null : (certs ?? null);
  listenSnapshot = port === undefined ? rest : { ...rest, tlsPort: port };
}

/**
 * The bind snapshot /health and pairing read. TLS SAN coverage is computed from the served
 * certs' validity at `now`, so an expired cert drops out of what is advertised while running.
 */
export function getGatewayListenSnapshot(now = Date.now()): GatewayListenSnapshot | null {
  if (!listenSnapshot || listenSnapshot.tlsPort === undefined || !tlsCertCoverage) {
    return listenSnapshot;
  }
  return { ...listenSnapshot, tlsCertSans: coveredTlsCertSans(tlsCertCoverage, now) };
}

export function clearGatewayListenAddressForTests(): void {
  listenSnapshot = null;
  tlsCertCoverage = null;
}

export function shouldTrustProxyHeaders(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[TRUST_PROXY_HEADERS_ENV]?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

export function normalizeListenHost(host: string | undefined): string {
  const trimmed = host?.trim();
  if (!trimmed) return '0.0.0.0';
  return trimmed;
}

export function isLoopbackGatewayHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === 'localhost') return true;
  if (normalized === '::1' || normalized === '[::1]') return true;
  if (net.isIP(normalized) === 4) return normalized.startsWith('127.');
  return false;
}

/** Who can reach a socket bound to `host`: this machine, one interface's network, or everyone. */
export function listenerScope(host: string): GatewayListener['scope'] {
  const normalized = normalizeListenHost(host);
  if (['0.0.0.0', '::', '[::]'].includes(normalized)) return 'all';
  return isLoopbackGatewayHost(normalized) ? 'loopback' : 'interface';
}

/** True when the gateway accepts connections from non-loopback peers (LAN/Tailscale pairing). */
export function isRemoteGatewayListenAllowed(host: string): boolean {
  return listenerScope(host) !== 'loopback';
}

export function remotePairingBlockedHint(host: string, port: number): string {
  return (
    `Gateway is listening on ${host}:${port} only — phones on your LAN cannot reach it. ` +
    'Restart with GATEWAY_HOST=0.0.0.0 (yarn farmdev does this for an activated credential store) or run farmslot up.'
  );
}
