// gateway-tls.ts — CLI-side view of the gateway's optional TLS (wss://) support.
//
// `farmslot certs setup` provisions certs here and `farmslot up` reads them to
// (a) pass the TLS env vars to the gateway it spawns and (b) emit wss://
// candidates first in the hosted Command Center connect payload. Two cert slots:
// the local cert (mkcert: localhost + LAN/VPN IPs) and the Tailscale cert
// (`tailscale cert`: publicly trusted `<host>.ts.net`). With both present the
// gateway serves the Tailscale one by SNI (see services/gateway/src/core/gateway-tls.ts).
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { deriveGatewayTlsPort } from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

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
  if (explicit !== null) return explicit;
  const raw = env.FARMSLOT_GATEWAY_TLS_PORT?.trim();
  if (!raw) return deriveGatewayTlsPort(port);
  const fromEnv = Number(raw);
  if (!Number.isInteger(fromEnv) || fromEnv <= 0 || fromEnv > 65535) {
    // Same rule the gateway enforces; failing here beats a gateway that silently skips TLS.
    throw new Error(
      `FARMSLOT_GATEWAY_TLS_PORT is invalid: "${raw}". Next: set it to a port 1-65535, or unset it to use --port + 1.`,
    );
  }
  return fromEnv;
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
