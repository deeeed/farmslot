import net from 'node:net';

export interface GatewayListenSnapshot {
  host: string;
  port: number;
  remotePairingAllowed: boolean;
}

const TRUST_PROXY_HEADERS_ENV = 'FARMSLOT_GATEWAY_TRUST_PROXY_HEADERS';
const TRUSTED_PROXY_PEERS_ENV = 'FARMSLOT_GATEWAY_TRUSTED_PROXY_PEERS';

function normalizePeerIp(value: string): string | null {
  const trimmed = value
    .trim()
    .replace(/^\[|\]$/gu, '')
    .toLowerCase();
  if (!trimmed) return null;
  const version = net.isIP(trimmed);
  if (version === 4) return trimmed;
  if (version !== 6) return null;
  const canonical = new URL(`http://[${trimmed}]`).hostname.slice(1, -1);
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
 */
export function configuredTrustedProxyPeers(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const raw = env[TRUSTED_PROXY_PEERS_ENV];
  if (!raw) return new Set();
  const peers = new Set<string>();
  for (const entry of raw.split(',')) {
    const normalized = normalizePeerIp(entry);
    if (normalized) peers.add(normalized);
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

export function setGatewayListenAddress(host: string | undefined, port: number): void {
  const normalizedHost = normalizeListenHost(host);
  listenSnapshot = {
    host: normalizedHost,
    port,
    remotePairingAllowed: isRemoteGatewayListenAllowed(normalizedHost),
  };
}

export function getGatewayListenSnapshot(): GatewayListenSnapshot | null {
  return listenSnapshot;
}

export function clearGatewayListenAddressForTests(): void {
  listenSnapshot = null;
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

/** True when the gateway accepts connections from non-loopback peers (LAN/Tailscale pairing). */
export function isRemoteGatewayListenAllowed(host: string): boolean {
  const normalized = normalizeListenHost(host);
  if (normalized === '0.0.0.0' || normalized === '::' || normalized === '[::]') return true;
  return !isLoopbackGatewayHost(normalized);
}

export function remotePairingBlockedHint(host: string, port: number): string {
  return (
    `Gateway is listening on ${host}:${port} only — phones on your LAN cannot reach it. ` +
    'Restart with GATEWAY_HOST=0.0.0.0 (yarn farmdev does this for an activated credential store) or run farmslot up.'
  );
}
