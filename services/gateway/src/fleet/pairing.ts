import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { hostname, type NetworkInterfaceInfo, networkInterfaces } from 'node:os';
import { promisify } from 'node:util';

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

import { certSanCoversHost, type GatewayTlsCertSanMatcher } from '../core/gateway-tls.js';
import { type GatewayListenSnapshot, getGatewayListenSnapshot } from '../core/listen-address.js';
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

export interface TailscaleServeRoute {
  gatewayUrl: string;
  /** True when the `/` handler itself proxies to Farmslot (same origin serves Command Center). */
  servesUi: boolean;
}

export interface TailscaleServeMatchOptions {
  /** Allowed upstream proxy scheme(s). Defaults to `'any'` (`http:` or `https:`). */
  upstreamScheme?: 'http' | 'https' | 'any';
  /** Bound listener address; ensures loopback Serve upstreams can actually reach the listener. */
  listenHost?: string | null;
}

export interface ReachablePairingCandidatesOptions {
  /** Pre-resolved Tailscale Serve HTTPS URLs (`wss://...`, assumed to serve UI on `/`). */
  tailscaleServeUrls?: readonly string[];
  /** Pre-resolved Tailscale Serve routes including whether `/` serves Farmslot UI. */
  tailscaleServeRoutes?: readonly TailscaleServeRoute[];
  /** Explicit public gateway URL override (`https://...` or `wss://...`). Defaults to `FARMSLOT_PUBLIC_URL`. */
  publicUrl?: string | null;
  /** Bound direct TLS listener port (if an active direct TLS server is listening). */
  directTlsPort?: number | null;
  /** SAN entries of the active direct TLS certificate; restricts direct TLS candidates to covered hosts/IPs. */
  directTlsCertSans?: GatewayTlsCertSanMatcher | null;
  /** Bound listen host; non-wildcard addresses restrict direct candidates to that bound interface. */
  listenHost?: string | null;
}

export type TailscaleExec = (
  command: string,
  args: readonly string[],
  options: { encoding: 'utf-8'; timeout: number },
) => Promise<{ stdout: string }>;

export interface PairingCandidatesDependencies {
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
  host?: string;
  listenSnapshot?: GatewayListenSnapshot | null;
  env?: NodeJS.ProcessEnv;
  execTailscale?: TailscaleExec;
}

const pairings = new Map<string, PairingRecord>();
const DEFAULT_TTL_SECONDS = 120;
const MAX_TTL_SECONDS = 600;
const MACOS_TAILSCALE_BINARY = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
const execFileAsync = promisify(execFile);

const defaultTailscaleExec: TailscaleExec = async (command, args, options) => {
  const { stdout } = await execFileAsync(command, [...args], options);
  return { stdout };
};

export async function pairingCandidates(
  params: PairingCandidatesParams = {},
  deps: PairingCandidatesDependencies = {},
): Promise<PairingCandidatesResult> {
  const env = deps.env ?? process.env;
  const listen =
    'listenSnapshot' in deps ? (deps.listenSnapshot ?? null) : getGatewayListenSnapshot();
  const explicitParamPort =
    typeof params.port === 'number' &&
    Number.isInteger(params.port) &&
    params.port > 0 &&
    params.port <= 65535
      ? params.port
      : null;
  const envPort = Number(env.GATEWAY_PORT || 7777);
  const fallbackPort =
    explicitParamPort ?? (Number.isFinite(envPort) && envPort > 0 ? envPort : 7777);
  const servePlainTargetPort = listen ? listen.port : fallbackPort;
  const directTlsPort = listen?.tlsPort ?? null;

  const exec = deps.execTailscale ?? defaultTailscaleExec;
  const [statusStdout, serveStdout] = await Promise.all([
    runTailscaleCommand(['status', '--json'], exec),
    runTailscaleCommand(['serve', 'status', '--json'], exec),
  ]);

  const tailnet = statusStdout ? parseTailscaleDnsNameFromStatus(statusStdout) : null;
  const serveRoutes = serveStdout
    ? mergeServeRoutes([
        ...parseTailscaleServeRoutes(serveStdout, servePlainTargetPort, {
          upstreamScheme: 'http',
          listenHost: listen?.host ?? null,
        }),
        ...(directTlsPort !== null && directTlsPort !== servePlainTargetPort
          ? parseTailscaleServeRoutes(serveStdout, directTlsPort, {
              upstreamScheme: 'https',
              listenHost: listen?.host ?? null,
            })
          : []),
      ])
    : [];

  const servePorts = new Set<number>();
  for (const route of serveRoutes) {
    try {
      const parsed = new URL(route.gatewayUrl);
      servePorts.add(parsed.port ? Number(parsed.port) : 443);
    } catch {
      // Ignore malformed URLs when extracting serve port hints.
    }
  }
  const advertisedPlainPort =
    explicitParamPort !== null &&
    !servePorts.has(explicitParamPort) &&
    explicitParamPort !== directTlsPort
      ? explicitParamPort
      : servePlainTargetPort;

  return {
    candidates: reachablePairingCandidates(
      advertisedPlainPort,
      deps.interfaces ?? networkInterfaces(),
      tailnet,
      deps.host ?? hostname().replace(/\.local$/, ''),
      {
        tailscaleServeRoutes: serveRoutes,
        publicUrl: env.FARMSLOT_PUBLIC_URL,
        directTlsPort,
        directTlsCertSans: listen?.tlsCertSans ?? null,
        listenHost: listen?.host ?? null,
      },
    ),
  };
}

export function reachablePairingCandidates(
  port: number,
  interfaces = networkInterfaces(),
  tailnet: string | null = null,
  host = hostname().replace(/\.local$/, ''),
  options?: ReachablePairingCandidatesOptions,
): PairingCandidate[] {
  const serveRoutes: TailscaleServeRoute[] =
    options?.tailscaleServeRoutes !== undefined
      ? [...options.tailscaleServeRoutes]
      : (options?.tailscaleServeUrls ?? []).map((gatewayUrl) => ({
          gatewayUrl,
          servesUi: true,
        }));
  const publicGatewayUrl = normalizePublicGatewayUrl(
    options && 'publicUrl' in options ? options.publicUrl : process.env.FARMSLOT_PUBLIC_URL,
  );
  const directTlsPort =
    typeof options?.directTlsPort === 'number' &&
    Number.isInteger(options.directTlsPort) &&
    options.directTlsPort > 0 &&
    options.directTlsPort <= 65535
      ? options.directTlsPort
      : null;
  const directTlsCertSans = options?.directTlsCertSans ?? null;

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
  let directTailnetDns = tailnet;
  let directTailnetIps = [...new Set(tailnetAddresses)];
  let directLanIps = [...new Set(lan.length ? lan : publicAddresses)];

  const boundHost = normalizeSpecificListenHost(options?.listenHost);
  if (boundHost !== null) {
    directTailnetIps = directTailnetIps.filter((ip) => ip.toLowerCase() === boundHost);
    directLanIps = directLanIps.filter((ip) => ip.toLowerCase() === boundHost);
    directTailnetDns =
      directTailnetDns &&
      (directTailnetDns.toLowerCase() === boundHost || directTailnetIps.length > 0)
        ? directTailnetDns
        : null;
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
    const isTailnet = isTailscaleMagicDnsHostname(publicHost);
    const matchingServeRoute = serveRoutes.find((route) => route.gatewayUrl === publicGatewayUrl);
    addCandidate({
      gatewayUrl: publicGatewayUrl,
      profileName: `${host} (${isTailnet ? 'Tailscale HTTPS' : 'HTTPS'})`,
      kind: isTailnet ? 'tailnet' : 'public',
      viaProxy: true,
      ...(matchingServeRoute && !matchingServeRoute.servesUi ? { servesUi: false } : {}),
    });
  }
  for (const route of serveRoutes) {
    addCandidate({
      gatewayUrl: route.gatewayUrl,
      profileName: `${host} (Tailscale HTTPS)`,
      kind: 'tailnet',
      viaProxy: true,
      ...(route.servesUi ? {} : { servesUi: false }),
    });
  }
  if (directTlsPort !== null) {
    const certCovers = (address: string): boolean =>
      !directTlsCertSans || certSanCoversHost(directTlsCertSans, address);
    if (directTailnetDns && certCovers(directTailnetDns)) {
      addCandidate({
        gatewayUrl: formatDirectGatewayUrl('wss', directTailnetDns, directTlsPort),
        profileName: `${host} (Tailscale TLS)`,
        kind: 'tailnet',
        directTls: true,
      });
    }
    for (const ip of directTailnetIps) {
      if (!certCovers(ip)) continue;
      addCandidate({
        gatewayUrl: formatDirectGatewayUrl('wss', ip, directTlsPort),
        profileName: `${host} (Tailscale TLS)`,
        kind: 'tailnet',
        directTls: true,
      });
    }
    for (const ip of directLanIps) {
      if (!certCovers(ip)) continue;
      addCandidate({
        gatewayUrl: formatDirectGatewayUrl('wss', ip, directTlsPort),
        profileName: `${host} (LAN TLS)`,
        kind: 'lan',
        directTls: true,
      });
    }
  }
  if (directTailnetDns) {
    addCandidate({
      gatewayUrl: formatDirectGatewayUrl('ws', directTailnetDns, port),
      profileName: `${host} (Tailscale)`,
      kind: 'tailnet',
    });
  }
  for (const ip of directTailnetIps) {
    addCandidate({
      gatewayUrl: formatDirectGatewayUrl('ws', ip, port),
      profileName: `${host} (Tailscale)`,
      kind: 'tailnet',
    });
  }
  for (const ip of directLanIps) {
    addCandidate({
      gatewayUrl: formatDirectGatewayUrl('ws', ip, port),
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

export function parseTailscaleServeHttpsUrls(
  stdout: string,
  targetPort: number,
  options?: TailscaleServeMatchOptions,
): string[] {
  return parseTailscaleServeRoutes(stdout, targetPort, options).map((route) => route.gatewayUrl);
}

export function parseTailscaleServeRoutes(
  stdout: string,
  targetPort: number,
  options?: TailscaleServeMatchOptions,
): TailscaleServeRoute[] {
  if (!Number.isInteger(targetPort) || targetPort <= 0 || targetPort > 65535) return [];
  const upstreamScheme = options?.upstreamScheme ?? 'any';
  const listenHost = options?.listenHost ?? null;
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

  const routes: TailscaleServeRoute[] = [];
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
    const matched = handlers ? selectServeHandlerForWs(handlers) : null;
    if (!matched) continue;
    const proxy = matched.handler.Proxy;
    if (
      typeof proxy !== 'string' ||
      !isLoopbackProxyForPort(proxy.trim(), targetPort, matched.mount, upstreamScheme, listenHost)
    ) {
      continue;
    }

    const rootHandler = handlers && isPlainObject(handlers['/']) ? handlers['/'] : null;
    const rootProxy = rootHandler?.Proxy;
    const servesUi =
      matched.mount === '/' ||
      (typeof rootProxy === 'string' &&
        isLoopbackProxyForPort(rootProxy.trim(), targetPort, '/', upstreamScheme, listenHost));

    routes.push({
      gatewayUrl: servePort === 443 ? `wss://${host}/ws` : `wss://${host}:${servePort}/ws`,
      servesUi,
    });
  }
  return mergeServeRoutes(routes);
}

function mergeServeRoutes(routes: readonly TailscaleServeRoute[]): TailscaleServeRoute[] {
  const byUrl = new Map<string, TailscaleServeRoute>();
  for (const route of routes) {
    const existing = byUrl.get(route.gatewayUrl);
    if (!existing) {
      byUrl.set(route.gatewayUrl, route);
    } else if (!existing.servesUi && route.servesUi) {
      byUrl.set(route.gatewayUrl, { ...existing, servesUi: true });
    }
  }
  return [...byUrl.values()];
}

function normalizeSpecificListenHost(listenHost: string | null | undefined): string | null {
  if (!listenHost) return null;
  const trimmed = listenHost
    .trim()
    .replace(/^\[|\]$/gu, '')
    .toLowerCase();
  if (!trimmed || trimmed === '0.0.0.0' || trimmed === '::') return null;
  if (trimmed === 'localhost') return '127.0.0.1';
  // Unresolved DNS hostnames cannot be safely matched against interface IPs;
  // only filter direct candidates when we have a literal IP (or localhost).
  if (net.isIP(trimmed) === 0) return null;
  return trimmed;
}

function listenerAcceptsLoopbackUpstream(
  listenHost: string | null | undefined,
  proxyHost: string,
): boolean {
  if (!listenHost) return true;
  const normalizedListen = listenHost
    .trim()
    .replace(/^\[|\]$/gu, '')
    .toLowerCase();
  if (
    !normalizedListen ||
    normalizedListen === '0.0.0.0' ||
    normalizedListen === '::' ||
    normalizedListen === 'localhost'
  ) {
    return true;
  }
  const normalizedProxy = proxyHost
    .trim()
    .replace(/^\[|\]$/gu, '')
    .toLowerCase();
  if (net.isIP(normalizedListen) === 4 && normalizedListen.startsWith('127.')) {
    return normalizedProxy === '127.0.0.1' || normalizedProxy === 'localhost';
  }
  if (normalizedListen === '::1') {
    return normalizedProxy === '::1' || normalizedProxy === 'localhost';
  }
  // Unresolved DNS hostname (non-IP): cannot rule out loopback without resolution.
  if (net.isIP(normalizedListen) === 0) return true;
  // Specific non-loopback IP (e.g. 192.168.1.10) does not accept loopback connections.
  return false;
}

export async function runTailscaleCommand(
  args: readonly string[],
  exec: TailscaleExec = defaultTailscaleExec,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  const opts = { encoding: 'utf-8' as const, timeout: 4000 };
  try {
    const { stdout } = await exec('tailscale', args, opts);
    return stdout;
  } catch (error) {
    if (
      platform === 'darwin' &&
      error !== null &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      try {
        const { stdout } = await exec(MACOS_TAILSCALE_BINARY, args, opts);
        return stdout;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function selectServeHandlerForWs(
  handlers: Record<string, unknown>,
): { mount: '/ws' | '/ws/' | '/'; handler: Record<string, unknown> } | null {
  for (const mount of ['/ws', '/ws/', '/'] as const) {
    if (mount in handlers) {
      const candidate = handlers[mount];
      return isPlainObject(candidate) ? { mount, handler: candidate } : null;
    }
  }
  return null;
}

function formatDirectGatewayUrl(scheme: 'ws' | 'wss', address: string, port: number): string {
  return scheme === 'wss' && port === 443
    ? `wss://${address}/ws`
    : `${scheme}://${address}:${port}/ws`;
}

function isLoopbackProxyForPort(
  proxy: string,
  targetPort: number,
  mount: '/ws' | '/ws/' | '/',
  upstreamScheme: 'http' | 'https' | 'any',
  listenHost: string | null,
): boolean {
  let proxyUrl: URL;
  try {
    proxyUrl = new URL(proxy);
  } catch {
    return false;
  }
  if (upstreamScheme === 'http' && proxyUrl.protocol !== 'http:') return false;
  if (upstreamScheme === 'https' && proxyUrl.protocol !== 'https:') return false;
  if (proxyUrl.protocol !== 'http:' && proxyUrl.protocol !== 'https:') return false;
  const allowedPath =
    mount === '/'
      ? proxyUrl.pathname === '/' || proxyUrl.pathname === ''
      : proxyUrl.pathname === '/' ||
        proxyUrl.pathname === '' ||
        proxyUrl.pathname === '/ws' ||
        proxyUrl.pathname === '/ws/';
  if (!allowedPath) return false;
  const host = proxyUrl.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
    return false;
  }
  if (!listenerAcceptsLoopbackUpstream(listenHost, host)) return false;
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
