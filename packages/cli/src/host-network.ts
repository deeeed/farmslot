// host-network.ts: the addresses this machine is reachable on, for the hosted Command
// Center connect payload (`farmslot up`) and cert SANs (`farmslot certs setup`):
// private LAN IPv4s, VPN IPv4s (Tailscale 100.64/10 and tunnel interfaces), and the
// Tailscale MagicDNS name when Tailscale is signed in.
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { hostname, type NetworkInterfaceInfo, networkInterfaces } from 'node:os';

import { parseTailscaleDnsNameFromStatus } from '@farmslot/protocol';

const MACOS_TAILSCALE_BINARY = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
const TAILSCALE_CGNAT = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
const TUNNEL_INTERFACE = /^(utun|tun|tap|wg|ppp|ipsec|tailscale)/i;
const PRIVATE_IPV4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

export interface HostNetwork {
  host: string;
  lanIps: string[];
  vpnIps: string[];
  /** Tailscale MagicDNS FQDN (`<host>.<tailnet>.ts.net`, no trailing dot), or null. */
  tailnetDns: string | null;
}

/** Split external IPv4s into LAN (private, else any) and VPN (Tailscale CGNAT or tunnel iface). */
export function classifyHostIPv4s(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): {
  lanIps: string[];
  vpnIps: string[];
} {
  const vpn: string[] = [];
  const other: string[] = [];
  for (const [name, list] of Object.entries(interfaces)) {
    for (const iface of list ?? []) {
      if (iface.family !== 'IPv4' || iface.internal) continue;
      const isVpn = TAILSCALE_CGNAT.test(iface.address) || TUNNEL_INTERFACE.test(name);
      (isVpn ? vpn : other).push(iface.address);
    }
  }
  const privateIps = other.filter((ip) => PRIVATE_IPV4.test(ip));
  return {
    lanIps: [...new Set(privateIps.length > 0 ? privateIps : other)],
    vpnIps: [...new Set(vpn)],
  };
}

/**
 * Run the Tailscale CLI (`tailscale` on PATH, else the macOS app binary). Returns null
 * when Tailscale is not installed.
 */
export function runTailscale(
  args: readonly string[],
  options: { timeout: number; inherit?: boolean },
): SpawnSyncReturns<string> | null {
  for (const binary of ['tailscale', MACOS_TAILSCALE_BINARY]) {
    const result = spawnSync(binary, [...args], {
      encoding: 'utf8',
      timeout: options.timeout,
      stdio: options.inherit ? 'inherit' : 'pipe',
    });
    // ENOENT: try the macOS app binary next.
    if (result.error && 'code' in result.error && result.error.code === 'ENOENT') continue;
    return result;
  }
  return null;
}

/** MagicDNS name when Tailscale is installed and signed in (BackendState "Running"). */
export function tailscaleDnsName(): string | null {
  const result = runTailscale(['status', '--json'], { timeout: 4000 });
  if (!result || result.status !== 0) return null;
  return tailscaleRunning(result.stdout) ? parseTailscaleDnsNameFromStatus(result.stdout) : null;
}

function tailscaleRunning(stdout: string): boolean {
  try {
    const status: unknown = JSON.parse(stdout);
    return (
      typeof status === 'object' &&
      status !== null &&
      'BackendState' in status &&
      status.BackendState === 'Running'
    );
  } catch {
    // Unparseable status: treat Tailscale as absent (LAN candidates still work).
    return false;
  }
}

let cached: HostNetwork | null = null;

/** Host network snapshot, read once per CLI process (one `tailscale status` spawn). */
export function hostNetwork(): HostNetwork {
  cached ??= {
    host: hostname().replace(/\.local$/, ''),
    ...classifyHostIPv4s(networkInterfaces()),
    tailnetDns: tailscaleDnsName(),
  };
  return cached;
}
