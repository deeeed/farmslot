// hosted-connect.ts: the hosted Command Center (https://farmslot.io/cc) connect
// payload `farmslot up` prints/opens: an ordered list of gateway candidates the
// page tries until one connects.
import type { TlsCertSans } from '@farmslot/protocol';
import { certSanCoversHost } from '@farmslot/protocol/node/tls-cert-sans';

import { type HostNetwork, hostNetwork } from './host-network.js';

export const HOSTED_COMMAND_CENTER_BASE = 'https://farmslot.io/cc';

export interface HostedGatewayCandidate {
  url: string;
  label: string;
}

/** The TLS listener the running gateway reports on /health (bound port + covered hosts). */
export interface BoundGatewayTls {
  port: number;
  /** Null when the gateway does not report coverage (older gateway): hosts are not filtered. */
  sans: TlsCertSans | null;
}

export interface HostedGatewayTarget {
  port: number;
  tls: BoundGatewayTls | null;
}

function encodeBase64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

// When TLS is active, the wss:// candidates come FIRST: a hosted HTTPS Command
// Center refuses ws:// as mixed content and picks the first reachable wss://
// candidate, while the ws:// entries remain for an http-origin CC or the local UI.
// A wss:// host is listed only when a served cert covers it (a Tailscale-only setup
// covers just `<host>.ts.net`), the same rule pairing.candidates applies. The
// MagicDNS name leads: its cert is publicly trusted and reachable from any tailnet
// device. Pure (network injected) for unit tests.
export function buildHostedGatewayCandidates(
  target: HostedGatewayTarget,
  network: HostNetwork,
): HostedGatewayCandidate[] {
  const { port, tls } = target;
  const { host, lanIps, vpnIps, tailnetDns } = network;
  const secure = tls ? secureCandidates(tls, network) : [];
  return [
    ...secure,
    { url: `ws://localhost:${port}/ws`, label: 'Local gateway' },
    ...lanIps.map((ip) => ({ url: `ws://${ip}:${port}/ws`, label: `${host} LAN` })),
    ...vpnIps.map((ip) => ({ url: `ws://${ip}:${port}/ws`, label: `${host} VPN` })),
    ...(tailnetDns ? [{ url: `ws://${tailnetDns}:${port}/ws`, label: `${host} Tailscale` }] : []),
  ];
}

function secureCandidates(tls: BoundGatewayTls, network: HostNetwork): HostedGatewayCandidate[] {
  const { host, lanIps, vpnIps, tailnetDns } = network;
  const sans = tls.sans;
  // Unknown coverage never claims the MagicDNS name (no cert covered it before Tailscale certs).
  const tailnet: Array<[string, string]> =
    tailnetDns && sans && certSanCoversHost(sans, tailnetDns)
      ? [[tailnetDns, `${host} Tailscale (TLS)`]]
      : [];
  const local: Array<[string, string]> = [
    ['localhost', 'Local gateway (TLS)'],
    ...lanIps.map((ip): [string, string] => [ip, `${host} LAN (TLS)`]),
    ...vpnIps.map((ip): [string, string] => [ip, `${host} VPN (TLS)`]),
  ];
  return [...tailnet, ...local.filter(([name]) => !sans || certSanCoversHost(sans, name))].map(
    ([name, label]) => ({ url: `wss://${name}:${tls.port}/ws`, label }),
  );
}

// Without a token the payload still pre-fills the gateway candidates; the Command
// Center then reuses a token it already stores or asks for one.
function connectPayload(target: HostedGatewayTarget, token: string | null, code?: string): string {
  return encodeBase64UrlJson({
    v: 1,
    gateways: buildHostedGatewayCandidates(target, hostNetwork()),
    ...(token ? { token } : {}),
    ...(code ? { code } : {}),
  });
}

export function hostedCommandCenterUrl(
  target: HostedGatewayTarget,
  token: string | null,
  code?: string,
): string {
  return `${HOSTED_COMMAND_CENTER_BASE}#doctor?connect=${connectPayload(target, token, code)}`;
}

/**
 * The Command Center the gateway itself serves, on its own http:// origin, so its ws://
 * connection is same-origin and no browser refuses it as mixed content.
 */
export function sameOriginCommandCenterUrl(
  port: number,
  token: string | null,
  code?: string,
): string {
  return `http://localhost:${port}#connect=${connectPayload({ port, tls: null }, token, code)}`;
}
