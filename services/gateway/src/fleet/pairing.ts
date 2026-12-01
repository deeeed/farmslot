import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { hostname, networkInterfaces } from 'node:os';

import { CredentialStoreRefusalError } from '@farmslot/credential-store';
import {
  isTailscaleMagicDnsHostname,
  type PairingAuthority,
  type PairingCandidate,
  type PairingCandidatesParams,
  type PairingCandidatesResult,
  type PairingCreateParams,
  type PairingCreateResult,
  type PairingExchangeParams,
  type PairingExchangeResult,
  parseTailscaleDnsNameFromStatus,
  type PersonDeviceDescription,
  type PersonSessionGrant,
} from '@farmslot/protocol';

import { parseGatewayTlsConfig } from '../core/gateway-tls.js';
import { GatewayMethodError } from '../core/method-error.js';
import type { GatewayAuthRuntime } from '../security/auth.js';

interface PairingRecord {
  code: string;
  gatewayUrl: string;
  profileName: string;
  expiresAtMs: number;
  authority: PairingAuthority;
  principalGeneration?: number;
}

export interface ReachablePairingCandidatesOptions {
  /** Pre-resolved Tailscale Serve HTTPS URLs (`wss://...`). Defaults to `tailscale serve status --json`. */
  tailscaleServeUrls?: readonly string[];
  /** Explicit public gateway URL override (`https://...` or `wss://...`). Defaults to `FARMSLOT_PUBLIC_URL`. */
  publicUrl?: string | null;
  /** Whether the gateway itself is serving direct TLS on `port`. Defaults to env TLS config check. */
  directTls?: boolean;
}

const pairings = new Map<string, PairingRecord>();
const DEFAULT_TTL_SECONDS = 120;
const MAX_TTL_SECONDS = 600;
const MACOS_TAILSCALE_BINARY = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

export function pairingCandidates(params: PairingCandidatesParams = {}): PairingCandidatesResult {
  const port = Number(params.port || process.env.GATEWAY_PORT || 7777);
  return { candidates: reachablePairingCandidates(Number.isFinite(port) ? port : 7777) };
}

export function reachablePairingCandidates(
  port: number,
  interfaces = networkInterfaces(),
  tailnet?: string | null,
  host = hostname().replace(/\.local$/, ''),
  options?: ReachablePairingCandidatesOptions,
): PairingCandidate[] {
  const resolvedTailnet = tailnet === undefined ? tailscaleDnsName() : tailnet;
  const serveUrls =
    options?.tailscaleServeUrls !== undefined
      ? options.tailscaleServeUrls
      : tailnet === undefined
        ? tailscaleServeHttpsUrls(port)
        : [];
  const publicGatewayUrl = normalizePublicGatewayUrl(
    options && 'publicUrl' in options ? options.publicUrl : process.env.FARMSLOT_PUBLIC_URL,
  );
  const directTls = options?.directTls ?? isDirectTlsOnPort(port);
  const directScheme = directTls ? 'wss' : 'ws';

  const lan: string[] = [];
  const publicAddresses: string[] = [];
  const tailnetAddresses: string[] = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const ip = entry.address;
      // Tailscale uses 100.64/10 and can itself live on a macOS utun interface.
      if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) {
        tailnetAddresses.push(ip);
        continue;
      }
      if (
        /^(utun|tun|tap|wg|ppp|ipsec)/i.test(name) ||
        /^10\.8\./.test(ip) ||
        /^169\.254\./.test(ip)
      )
        continue;
      const isPrivate =
        /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
      (isPrivate ? lan : publicAddresses).push(ip);
    }
  }

  const candidates: PairingCandidate[] = [];
  const seenUrls = new Set<string>();
  const addCandidate = (candidate: PairingCandidate): void => {
    if (seenUrls.has(candidate.gatewayUrl)) return;
    seenUrls.add(candidate.gatewayUrl);
    candidates.push(candidate);
  };

  if (publicGatewayUrl) {
    const publicHost = new URL(publicGatewayUrl).hostname;
    const label = isTailscaleMagicDnsHostname(publicHost) ? 'Tailscale HTTPS' : 'HTTPS';
    addCandidate({
      gatewayUrl: publicGatewayUrl,
      profileName: `${host} (${label})`,
      kind: 'tailnet',
    });
  }
  for (const serveUrl of serveUrls) {
    addCandidate({
      gatewayUrl: serveUrl,
      profileName: `${host} (Tailscale HTTPS)`,
      kind: 'tailnet',
    });
  }
  if (resolvedTailnet) {
    addCandidate({
      gatewayUrl: formatDirectGatewayUrl(directScheme, resolvedTailnet, port),
      profileName: `${host} (Tailscale)`,
      kind: 'tailnet',
    });
  }
  for (const ip of new Set(tailnetAddresses)) {
    addCandidate({
      gatewayUrl: formatDirectGatewayUrl(directScheme, ip, port),
      profileName: `${host} (Tailscale)`,
      kind: 'tailnet',
    });
  }
  for (const ip of new Set(lan.length ? lan : publicAddresses)) {
    addCandidate({
      gatewayUrl: formatDirectGatewayUrl(directScheme, ip, port),
      profileName: `${host} (LAN)`,
      kind: 'lan',
    });
  }
  return candidates;
}

export function normalizePublicGatewayUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'wss:') {
    return null;
  }
  if (!parsed.hostname) return null;
  const portSuffix = parsed.port && parsed.port !== '443' ? `:${parsed.port}` : '';
  const cleanPath = parsed.pathname.replace(/\/+$/u, '');
  const wsPath = cleanPath.endsWith('/ws') ? cleanPath : `${cleanPath}/ws`;
  return `wss://${parsed.hostname}${portSuffix}${wsPath}`;
}

export function parseTailscaleServeHttpsUrls(stdout: string, targetPort: number): string[] {
  if (!Number.isInteger(targetPort) || targetPort <= 0 || targetPort > 65535) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (!isPlainObject(parsed)) return [];
  const tcp = isPlainObject(parsed.TCP) ? parsed.TCP : null;
  const web = isPlainObject(parsed.Web) ? parsed.Web : null;
  if (!tcp || !web) return [];

  const urls = new Set<string>();
  for (const [hostPort, webEntry] of Object.entries(web)) {
    if (!isPlainObject(webEntry)) continue;
    const lastColon = hostPort.lastIndexOf(':');
    if (lastColon <= 0) continue;
    const host = hostPort.slice(0, lastColon).trim().replace(/\.$/, '').toLowerCase();
    const portStr = hostPort.slice(lastColon + 1).trim();
    if (!host || !/^\d+$/u.test(portStr)) continue;
    const servePort = Number(portStr);
    if (!Number.isInteger(servePort) || servePort <= 0 || servePort > 65535) continue;

    const tcpEntry = tcp[portStr];
    if (!isPlainObject(tcpEntry) || tcpEntry.HTTPS !== true) continue;

    const handlers = isPlainObject(webEntry.Handlers) ? webEntry.Handlers : null;
    const rootHandler = handlers && isPlainObject(handlers['/']) ? handlers['/'] : null;
    const proxy = rootHandler?.Proxy;
    if (typeof proxy !== 'string' || !isLoopbackProxyForPort(proxy.trim(), targetPort)) continue;

    urls.add(servePort === 443 ? `wss://${host}/ws` : `wss://${host}:${servePort}/ws`);
  }
  return [...urls];
}

export type TailscaleSpawn = (
  command: string,
  args: readonly string[],
  options: { encoding: 'utf-8'; timeout: number },
) => { error?: Error; status: number | null; stdout: string };

export function runTailscaleCommand(
  args: string[],
  spawn: TailscaleSpawn = spawnSync,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const opts = { encoding: 'utf-8' as const, timeout: 4000 };
  const primary = spawn('tailscale', args, opts);
  if (!primary.error && primary.status === 0) return primary.stdout;
  if (
    platform === 'darwin' &&
    primary.error &&
    'code' in primary.error &&
    primary.error.code === 'ENOENT'
  ) {
    const fallback = spawn(MACOS_TAILSCALE_BINARY, args, opts);
    if (!fallback.error && fallback.status === 0) return fallback.stdout;
  }
  return null;
}

function tailscaleDnsName(): string | null {
  const stdout = runTailscaleCommand(['status', '--json']);
  return stdout ? parseTailscaleDnsNameFromStatus(stdout) : null;
}

function tailscaleServeHttpsUrls(targetPort: number): string[] {
  const stdout = runTailscaleCommand(['serve', 'status', '--json']);
  return stdout ? parseTailscaleServeHttpsUrls(stdout, targetPort) : [];
}

function isDirectTlsOnPort(port: number, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const tls = parseGatewayTlsConfig(env);
    return tls !== null && tls.port === port;
  } catch {
    return false;
  }
}

function formatDirectGatewayUrl(scheme: 'ws' | 'wss', address: string, port: number): string {
  return scheme === 'wss' && port === 443
    ? `wss://${address}/ws`
    : `${scheme}://${address}:${port}/ws`;
}

function isLoopbackProxyForPort(proxy: string, targetPort: number): boolean {
  let proxyUrl: URL;
  try {
    proxyUrl = new URL(proxy);
  } catch {
    return false;
  }
  if (proxyUrl.protocol !== 'http:' && proxyUrl.protocol !== 'https:') return false;
  if (proxyUrl.pathname !== '/' && proxyUrl.pathname !== '') return false;
  const host = proxyUrl.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
    return false;
  }
  const effectivePort = proxyUrl.port
    ? Number(proxyUrl.port)
    : proxyUrl.protocol === 'https:'
      ? 443
      : 80;
  return effectivePort === targetPort;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function pairingCreate(
  params: PairingCreateParams,
  runtime: GatewayAuthRuntime,
): PairingCreateResult {
  if (typeof params?.gatewayUrl !== 'string') {
    throw new Error('pairing.create requires gatewayUrl');
  }
  const gatewayUrl = params.gatewayUrl.trim();
  if (!gatewayUrl.startsWith('ws://') && !gatewayUrl.startsWith('wss://')) {
    throw new Error('pairing.create requires gatewayUrl starting with ws:// or wss://');
  }
  if (!params.authority || typeof params.authority !== 'object') {
    throw new Error('pairing.create requires authority');
  }
  if (runtime.resolver.isSoloMode()) {
    throw new Error(
      'Pairing requires an activated gateway with an active admin credential; issue the owner credential first.',
    );
  }
  let principalGeneration: number | undefined;
  if (params.authority.kind === 'existing-principal') {
    if (typeof params.authority.principalId !== 'string' || !params.authority.principalId) {
      throw new Error('existing-principal authority requires principalId');
    }
    const principal = runtime.store.findPrincipal(params.authority.principalId);
    if (!principal) {
      throw new Error(`Pairing principal '${params.authority.principalId}' does not exist`);
    }
    principalGeneration = principal.generation ?? 0;
  } else if (params.authority.kind === 'new-service-principal') {
    if (
      typeof params.authority.displayName !== 'string' ||
      !params.authority.displayName.trim() ||
      !validPairingRoles(params.authority.roles)
    ) {
      throw new Error('new-service-principal authority requires displayName and roles');
    }
  } else {
    throw new Error('pairing.create authority kind is invalid');
  }

  const requestedTtl = Number(params.ttlSeconds ?? DEFAULT_TTL_SECONDS);
  if (!Number.isFinite(requestedTtl)) throw new Error('pairing.create ttlSeconds must be numeric');
  const ttlSeconds = Math.min(Math.max(requestedTtl, 30), MAX_TTL_SECONDS);
  const code = randomBytes(24).toString('base64url');
  const expiresAtMs = Date.now() + ttlSeconds * 1000;
  const profileName = params.profileName?.trim() || 'Farmslot Remote';
  pairings.set(code, {
    code,
    gatewayUrl,
    profileName,
    expiresAtMs,
    authority: structuredClone(params.authority),
    ...(principalGeneration !== undefined ? { principalGeneration } : {}),
  });
  pruneExpiredPairings();
  return {
    url: gatewayUrl,
    code,
    profileName,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

function validPairingRoles(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (binding) =>
        binding !== null &&
        typeof binding === 'object' &&
        ((binding as { role?: unknown }).role === 'admin' ||
          (binding as { role?: unknown }).role === 'operator') &&
        (binding as { scope?: { kind?: unknown } }).scope?.kind === 'global',
    )
  );
}

export function pairingExchange(
  params: PairingExchangeParams,
  runtime: GatewayAuthRuntime,
): PairingExchangeResult {
  const record = livePairingRecord(params?.code);
  const code = record.code;
  if (
    record.authority.kind === 'existing-principal' &&
    runtime.store.findPrincipal(record.authority.principalId)?.subject.type === 'person'
  )
    throw new GatewayMethodError(
      'AUTH_PERSON_SESSION_REQUIRED',
      'Sign in using a current Farmslot client.',
    );
  let issue;
  try {
    issue =
      record.authority.kind === 'existing-principal'
        ? runtime.writer.issueCredential(
            record.authority.principalId,
            record.profileName,
            'paired',
            record.principalGeneration,
          )
        : runtime.writer.provisionPairedServicePrincipal(
            record.authority.displayName,
            record.authority.roles,
            record.profileName,
          );
  } catch (error) {
    if (!(error instanceof CredentialStoreRefusalError)) throw error;
    // An invalid grant cannot become valid later. Infrastructure failures keep
    // the code available for retry and still propagate to the caller.
    pairings.delete(code);
    throw new GatewayMethodError('PAIRING_FAILED', 'Pairing authority is no longer valid');
  }
  pairings.delete(code);
  return {
    profile: {
      name: record.profileName,
      url: record.gatewayUrl,
      authMode: 'token',
      secret: issue.secret,
    },
    expiresAt: new Date(record.expiresAtMs).toISOString(),
  };
}

export async function pairingExchangePersonSession(
  code: string,
  device: PersonDeviceDescription,
  runtime: GatewayAuthRuntime,
): Promise<PersonSessionGrant> {
  const record = livePairingRecord(code);
  if (
    record.authority.kind !== 'existing-principal' ||
    runtime.store.findPrincipal(record.authority.principalId)?.subject.type !== 'person'
  )
    throw new GatewayMethodError(
      'AUTH_PERSON_REQUIRED',
      'This code is for a service or node, not a person sign-in.',
    );
  // The code is single-use: claim it before the session's secrets are derived, so a second
  // exchange during that wait finds it gone. Infrastructure failures give it back for retry.
  pairings.delete(record.code);
  try {
    return await runtime.writer.issuePersonSession(
      record.authority.principalId,
      record.principalGeneration ?? 0,
      device,
    );
  } catch (error) {
    if (!(error instanceof CredentialStoreRefusalError)) {
      pairings.set(record.code, record);
      throw error;
    }
    throw new GatewayMethodError('PAIRING_FAILED', 'Pairing authority is no longer valid');
  }
}

function livePairingRecord(value: unknown): PairingRecord {
  if (typeof value !== 'string' || !value.trim())
    throw new GatewayMethodError('PAIRING_FAILED', 'Pairing requires a code.');
  const code = value.trim();
  const record = pairings.get(code);
  if (!record || record.expiresAtMs <= Date.now()) {
    pairings.delete(code);
    throw new GatewayMethodError('PAIRING_FAILED', 'Pairing code is invalid or expired');
  }
  return record;
}

function pruneExpiredPairings(): void {
  const now = Date.now();
  for (const [code, record] of pairings) {
    if (record.expiresAtMs <= now) pairings.delete(code);
  }
}
