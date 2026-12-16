// gateway-tls.ts — CLI-side view of the gateway's optional TLS (wss://) support.
//
// `farmslot certs setup` provisions certs here and `farmslot up` reads them to
// (a) pass the TLS env vars to the gateway it spawns and (b) emit wss://
// candidates first in the hosted Command Center connect payload. Two cert slots:
// the local cert (mkcert: localhost + LAN/VPN IPs) and the Tailscale cert
// (`tailscale cert`: publicly trusted `<host>.ts.net`). With both present the
// gateway serves the Tailscale one by SNI (see services/gateway/src/core/gateway-tls.ts).
import { X509Certificate } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { deriveGatewayTlsPort } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { hostNetwork } from './host-network.js';

export function gatewayCertsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(currentFarmPaths('node', env).config, 'certs');
}

export function defaultGatewayCertPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(gatewayCertsDir(env), 'farmslot-local.pem');
}

export function defaultGatewayKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(gatewayCertsDir(env), 'farmslot-local-key.pem');
}

export function tailscaleGatewayCertPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(gatewayCertsDir(env), 'farmslot-tailscale.pem');
}

export function tailscaleGatewayKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(gatewayCertsDir(env), 'farmslot-tailscale-key.pem');
}

interface TlsPairPaths {
  certPath: string;
  keyPath: string;
}

export interface ResolvedGatewayTls extends TlsPairPaths {
  port: number;
  /** Second cert the gateway serves by SNI (the Tailscale cert when both slots exist). */
  sni: TlsPairPaths | null;
}

/**
 * TLS port for a gateway on `port`: explicit `--tls-port` → FARMSLOT_GATEWAY_TLS_PORT →
 * `port + 1` (so the default 7777 keeps 7778 and `--port 17890` gets 17891).
 */
export function resolveGatewayTlsPort(
  port: number,
  explicit: number | null = null,
  env: NodeJS.ProcessEnv = process.env,
): number {
  return explicit ?? (Number(env.FARMSLOT_GATEWAY_TLS_PORT?.trim()) || deriveGatewayTlsPort(port));
}

function existingPair(certPath: string | undefined, keyPath: string | undefined) {
  return certPath && keyPath && existsSync(certPath) && existsSync(keyPath)
    ? { certPath, keyPath }
    : null;
}

/**
 * Resolve the TLS material `farmslot up` should hand the gateway, or null when
 * TLS is not set up. Primary: explicit FARMSLOT_GATEWAY_TLS_CERT/KEY env (when
 * both exist) → the local cert → the Tailscale cert alone. The Tailscale cert
 * rides along as the SNI cert whenever a different primary exists.
 */
export function resolveGatewayTls(
  port: number,
  explicitTlsPort: number | null = null,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedGatewayTls | null {
  const tailscale = existingPair(tailscaleGatewayCertPath(env), tailscaleGatewayKeyPath(env));
  const primary =
    existingPair(env.FARMSLOT_GATEWAY_TLS_CERT?.trim(), env.FARMSLOT_GATEWAY_TLS_KEY?.trim()) ??
    existingPair(defaultGatewayCertPath(env), defaultGatewayKeyPath(env)) ??
    tailscale;
  if (!primary) return null;
  return {
    ...primary,
    port: resolveGatewayTlsPort(port, explicitTlsPort, env),
    sni: tailscale && tailscale.certPath !== primary.certPath ? tailscale : null,
  };
}

/** Gateway env vars (absolute paths) that make a spawned/installed gateway serve this TLS config. */
export function gatewayTlsEnv(tls: ResolvedGatewayTls | null): Record<string, string> {
  if (!tls) return {};
  return {
    FARMSLOT_GATEWAY_TLS_CERT: resolve(tls.certPath),
    FARMSLOT_GATEWAY_TLS_KEY: resolve(tls.keyPath),
    FARMSLOT_GATEWAY_TLS_PORT: String(tls.port),
    ...(tls.sni
      ? {
          FARMSLOT_GATEWAY_TLS_SNI_CERT: resolve(tls.sni.certPath),
          FARMSLOT_GATEWAY_TLS_SNI_KEY: resolve(tls.sni.keyPath),
        }
      : {}),
  };
}

/** True when a resolved cert covers this host's Tailscale MagicDNS name. */
export function gatewayTlsCoversTailnet(tls: ResolvedGatewayTls | null): boolean {
  const tailnetDns = tls ? hostNetwork().tailnetDns : null;
  return Boolean(tls && tailnetDns && gatewayTlsCoversHost(tls, tailnetDns));
}

/** True when one of the resolved certs covers `host` (X.509 hostname rules). */
function gatewayTlsCoversHost(tls: ResolvedGatewayTls, host: string): boolean {
  return [tls.certPath, tls.sni?.certPath].some((path) => {
    if (!path) return false;
    try {
      return new X509Certificate(readFileSync(path)).checkHost(host) !== undefined;
    } catch {
      // An unreadable/garbled cert covers nothing; the gateway reports the real error.
      return false;
    }
  });
}
