// gateway-tls.ts — optional TLS for the gateway so the same daemon can serve
// wss:// (in addition to plaintext ws://). A hosted HTTPS Command Center
// (https://farmslot.io/cc) cannot open a ws:// socket to a local gateway —
// Chrome 150 blocks it as mixed content and the per-site "Insecure content"
// setting does not override it — but wss:// is not mixed content, so a
// locally-trusted TLS websocket restores the hosted-CC → local-gateway path.
//
// TLS is env-driven and purely additive: with no cert configured the gateway
// behaves exactly as before (ws:// only). `farmslot certs setup` provisions a
// locally-trusted cert (mkcert) and `farmslot up` wires these env vars.

import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import net from 'node:net';

import { DEFAULT_GATEWAY_TLS_PORT } from '@farmslot/protocol';

export interface GatewayTlsCertSanMatcher {
  dnsNames: string[];
  ipAddresses: string[];
}

export interface GatewayTlsConfig {
  certPath: string;
  keyPath: string;
  port: number;
}

export interface GatewayTlsMaterial {
  cert: Buffer;
  key: Buffer;
  certPath: string;
  keyPath: string;
  port: number;
}

/**
 * Parse TLS config from env without touching the filesystem (pure — unit-testable).
 * Returns null when TLS is disabled (neither cert nor key set). Throws a teaching
 * error when the config is half-set, since that is always an operator mistake.
 */
export function parseGatewayTlsConfig(env: NodeJS.ProcessEnv): GatewayTlsConfig | null {
  const certPath = env.FARMSLOT_GATEWAY_TLS_CERT?.trim();
  const keyPath = env.FARMSLOT_GATEWAY_TLS_KEY?.trim();

  if (!certPath && !keyPath) return null;
  if (!certPath || !keyPath) {
    const missing = certPath ? 'FARMSLOT_GATEWAY_TLS_KEY' : 'FARMSLOT_GATEWAY_TLS_CERT';
    throw new Error(
      `Gateway TLS is half-configured — ${missing} is not set. ` +
        'Next: set both FARMSLOT_GATEWAY_TLS_CERT and FARMSLOT_GATEWAY_TLS_KEY (or run `farmslot certs setup`), then restart the gateway.',
    );
  }

  const rawPort = env.FARMSLOT_GATEWAY_TLS_PORT?.trim();
  const port = rawPort ? Number(rawPort) : DEFAULT_GATEWAY_TLS_PORT;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(
      `Gateway TLS port is invalid: "${rawPort}". ` +
        'Next: set FARMSLOT_GATEWAY_TLS_PORT to a number between 1 and 65535, or unset it to use the default 7778.',
    );
  }

  return { certPath, keyPath, port };
}

/**
 * Resolve TLS material (reads cert + key from disk). Returns null when TLS is
 * disabled. Throws a teaching error when configured paths cannot be read so the
 * operator learns the exact escape instead of getting a raw ENOENT.
 */
export function loadGatewayTlsMaterial(
  env: NodeJS.ProcessEnv = process.env,
): GatewayTlsMaterial | null {
  const config = parseGatewayTlsConfig(env);
  if (!config) return null;

  let cert: Buffer;
  let key: Buffer;
  try {
    cert = readFileSync(config.certPath);
  } catch (err) {
    throw new Error(
      `Gateway TLS cert not readable at ${config.certPath}: ${(err as Error).message}. ` +
        'Next: run `farmslot certs setup` to provision it, or point FARMSLOT_GATEWAY_TLS_CERT at an existing PEM.',
    );
  }
  try {
    key = readFileSync(config.keyPath);
  } catch (err) {
    throw new Error(
      `Gateway TLS key not readable at ${config.keyPath}: ${(err as Error).message}. ` +
        'Next: run `farmslot certs setup` to provision it, or point FARMSLOT_GATEWAY_TLS_KEY at an existing PEM.',
    );
  }

  return { cert, key, certPath: config.certPath, keyPath: config.keyPath, port: config.port };
}

/** Extract DNS and IP Subject Alternative Names from a PEM-encoded X.509 certificate. */
export function extractCertSanEntries(certPem: Buffer | string): GatewayTlsCertSanMatcher {
  try {
    const x509 = new X509Certificate(certPem);
    return parseSubjectAltName(x509.subjectAltName ?? '');
  } catch {
    return { dnsNames: [], ipAddresses: [] };
  }
}

export function parseSubjectAltName(san: string): GatewayTlsCertSanMatcher {
  const dnsNames: string[] = [];
  const ipAddresses: string[] = [];
  for (const rawPart of san.split(',')) {
    const part = rawPart.trim();
    if (part.startsWith('DNS:')) {
      const dns = part.slice(4).trim().replace(/\.$/u, '').toLowerCase();
      if (dns) dnsNames.push(dns);
    } else if (part.startsWith('IP Address:')) {
      const ip = part.slice('IP Address:'.length).trim().toLowerCase();
      if (ip) ipAddresses.push(ip);
    }
  }
  return { dnsNames: [...new Set(dnsNames)], ipAddresses: [...new Set(ipAddresses)] };
}

/** True when the certificate's DNS or IP SANs cover `hostOrIp` (supports single-label `*` wildcards). */
export function certSanCoversHost(san: GatewayTlsCertSanMatcher, hostOrIp: string): boolean {
  const normalized = hostOrIp
    .trim()
    .replace(/^\[|\]$/gu, '')
    .replace(/\.$/u, '')
    .toLowerCase();
  if (!normalized) return false;
  if (net.isIP(normalized) !== 0) {
    return san.ipAddresses.includes(normalized);
  }
  for (const pattern of san.dnsNames) {
    if (pattern === normalized) return true;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1);
      const firstDot = normalized.indexOf('.');
      if (firstDot > 0 && normalized.slice(firstDot) === suffix) {
        return true;
      }
    }
  }
  return false;
}
