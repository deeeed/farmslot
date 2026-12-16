// hosted-connect.ts: the hosted Command Center (https://farmslot.io/cc) connect
// payload `farmslot up` prints/opens: an ordered list of gateway candidates the
// page tries until one connects.
import { type HostNetwork, hostNetwork } from './host-network.js';

export const HOSTED_COMMAND_CENTER_BASE = 'https://farmslot.io/cc';

export interface HostedGatewayCandidate {
  url: string;
  label: string;
}

export interface HostedGatewayTarget {
  port: number;
  tlsPort: number | null;
  /** True when a served TLS cert covers the Tailscale MagicDNS name (e.g. `tailscale cert`). */
  tailnetTls?: boolean;
}

function encodeBase64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

// When TLS is active, the wss:// candidates come FIRST: a hosted HTTPS Command
// Center refuses ws:// as mixed content and picks the first reachable wss://
// candidate, while the ws:// entries remain for an http-origin CC or the local UI.
// The Tailscale MagicDNS wss:// leads when a cert covers it: it is publicly trusted
// and reachable from any tailnet device. Pure (network injected) for unit tests.
export function buildHostedGatewayCandidates(
  target: HostedGatewayTarget,
  network: HostNetwork,
): HostedGatewayCandidate[] {
  const { port, tlsPort } = target;
  const { host, lanIps, vpnIps, tailnetDns } = network;
  const secure: HostedGatewayCandidate[] = tlsPort
    ? [
        ...(tailnetDns && target.tailnetTls
          ? [{ url: `wss://${tailnetDns}:${tlsPort}/ws`, label: `${host} Tailscale (TLS)` }]
          : []),
        { url: `wss://localhost:${tlsPort}/ws`, label: 'Local gateway (TLS)' },
        ...lanIps.map((ip) => ({ url: `wss://${ip}:${tlsPort}/ws`, label: `${host} LAN (TLS)` })),
        ...vpnIps.map((ip) => ({ url: `wss://${ip}:${tlsPort}/ws`, label: `${host} VPN (TLS)` })),
      ]
    : [];
  return [
    ...secure,
    { url: `ws://localhost:${port}/ws`, label: 'Local gateway' },
    ...lanIps.map((ip) => ({ url: `ws://${ip}:${port}/ws`, label: `${host} LAN` })),
    ...vpnIps.map((ip) => ({ url: `ws://${ip}:${port}/ws`, label: `${host} VPN` })),
    ...(tailnetDns ? [{ url: `ws://${tailnetDns}:${port}/ws`, label: `${host} Tailscale` }] : []),
  ];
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
  return `http://localhost:${port}#connect=${connectPayload({ port, tlsPort: null }, token, code)}`;
}
