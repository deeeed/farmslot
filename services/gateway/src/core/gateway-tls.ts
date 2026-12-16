// gateway-tls.ts — optional TLS for the gateway so the same daemon can serve
// wss:// (in addition to plaintext ws://). A hosted HTTPS Command Center
// (https://farmslot.io/cc) cannot open a ws:// socket to a local gateway —
// Chrome 150 blocks it as mixed content and the per-site "Insecure content"
// setting does not override it — but wss:// is not mixed content, so a
// locally-trusted TLS websocket restores the hosted-CC → local-gateway path.
//
// TLS is env-driven and purely additive: with no cert configured the gateway
// behaves exactly as before (ws:// only). `farmslot certs setup` provisions a
// locally-trusted cert (mkcert) and/or a Tailscale cert, and `farmslot up` wires
// these env vars. With a second (SNI) cert, one TLS port serves both: a client
// whose SNI the SNI cert covers (e.g. `<host>.ts.net`) gets it, every other name
// (localhost, LAN IPs, which send no SNI) gets the primary cert.

import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ServerOptions } from 'node:https';
import { createSecureContext } from 'node:tls';

import { deriveGatewayTlsPort, type TlsCertSans } from '@farmslot/protocol';

interface GatewayTlsPairPaths {
  certPath: string;
  keyPath: string;
}

export interface GatewayTlsConfig extends GatewayTlsPairPaths {
  port: number;
  /** Optional second cert served when the client's SNI matches its SANs. */
  sni: GatewayTlsPairPaths | null;
}

export interface GatewayTlsPair extends GatewayTlsPairPaths {
  cert: Buffer;
  key: Buffer;
}

export interface GatewayTlsMaterial extends GatewayTlsPair {
  port: number;
  sni: GatewayTlsPair | null;
}

function parseCertKeyPair(
  certPath: string | undefined,
  keyPath: string | undefined,
  certVar: string,
  keyVar: string,
): GatewayTlsPairPaths | null {
  if (!certPath && !keyPath) return null;
  if (!certPath || !keyPath) {
    const missing = certPath ? keyVar : certVar;
    throw new Error(
      `Gateway TLS is half-configured: ${missing} is not set. ` +
        `Next: set both ${certVar} and ${keyVar} (or run \`farmslot certs setup\`), then restart the gateway.`,
    );
  }
  return { certPath, keyPath };
}

/**
 * Parse TLS config from env without touching the filesystem (pure — unit-testable).
 * Returns null when TLS is disabled (neither cert nor key set). Throws a teaching
 * error when the config is half-set, since that is always an operator mistake.
 */
export function parseGatewayTlsConfig(env: NodeJS.ProcessEnv): GatewayTlsConfig | null {
  const primary = parseCertKeyPair(
    env.FARMSLOT_GATEWAY_TLS_CERT?.trim(),
    env.FARMSLOT_GATEWAY_TLS_KEY?.trim(),
    'FARMSLOT_GATEWAY_TLS_CERT',
    'FARMSLOT_GATEWAY_TLS_KEY',
  );
  if (!primary) return null;
  const sni = parseCertKeyPair(
    env.FARMSLOT_GATEWAY_TLS_SNI_CERT?.trim(),
    env.FARMSLOT_GATEWAY_TLS_SNI_KEY?.trim(),
    'FARMSLOT_GATEWAY_TLS_SNI_CERT',
    'FARMSLOT_GATEWAY_TLS_SNI_KEY',
  );

  const rawPort = env.FARMSLOT_GATEWAY_TLS_PORT?.trim();
  const port = rawPort ? Number(rawPort) : deriveGatewayTlsPort(Number(env.GATEWAY_PORT) || 7777);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(
      `Gateway TLS port is invalid: "${rawPort ?? port}". ` +
        'Next: set FARMSLOT_GATEWAY_TLS_PORT to a number between 1 and 65535, or unset it to use GATEWAY_PORT + 1.',
    );
  }

  return { ...primary, port, sni };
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
  return {
    ...readTlsPair(config, 'FARMSLOT_GATEWAY_TLS'),
    port: config.port,
    sni: config.sni ? readTlsPair(config.sni, 'FARMSLOT_GATEWAY_TLS_SNI') : null,
  };
}

function readTlsPair(paths: GatewayTlsPairPaths, envPrefix: string): GatewayTlsPair {
  const read = (path: string, kind: 'cert' | 'key'): Buffer => {
    try {
      return readFileSync(path);
    } catch (err) {
      throw new Error(
        `Gateway TLS ${kind} not readable at ${path}: ${(err as Error).message}. ` +
          `Next: run \`farmslot certs setup\` to provision it, or point ${envPrefix}_${kind.toUpperCase()} at an existing PEM.`,
      );
    }
  };
  return { ...paths, cert: read(paths.certPath, 'cert'), key: read(paths.keyPath, 'key') };
}

/**
 * HTTPS server options for the TLS listener. With an SNI cert, `SNICallback` serves
 * it to clients whose SNI it covers (X.509 hostname rules) and the primary cert to
 * everyone else, so `<host>.ts.net` and LAN IPs both validate on one port.
 */
export function gatewayTlsServerOptions(material: GatewayTlsMaterial): ServerOptions {
  const base = { cert: material.cert, key: material.key };
  const sni = material.sni;
  if (!sni) return base;
  const primaryContext = createSecureContext(base);
  const sniContext = createSecureContext({ cert: sni.cert, key: sni.key });
  const sniX509 = new X509Certificate(sni.cert);
  return {
    ...base,
    SNICallback: (servername, callback) => {
      callback(null, sniX509.checkHost(servername) ? sniContext : primaryContext);
    },
  };
}

/** One served cert's coverage and validity window, kept so readers filter expiry at read time. */
export interface TlsCertCoverage {
  sans: TlsCertSans;
  validFromMs: number;
  validToMs: number;
}

/** Coverage of every cert the listener serves (primary, then SNI); unparseable PEMs cover nothing. */
export function gatewayTlsCertCoverage(material: GatewayTlsMaterial): TlsCertCoverage[] {
  const coverage: TlsCertCoverage[] = [];
  for (const cert of [material.cert, material.sni?.cert]) {
    if (!cert) continue;
    try {
      const x509 = new X509Certificate(cert);
      coverage.push({
        sans: parseSubjectAltName(x509.subjectAltName ?? ''),
        validFromMs: Date.parse(x509.validFrom),
        validToMs: Date.parse(x509.validTo),
      });
    } catch {
      // The TLS server already refused an unparseable PEM at startup; it covers nothing.
      continue;
    }
  }
  return coverage;
}

/**
 * Union of DNS/IP SANs across the certs valid at `now`: every host the listener can serve.
 * Evaluated on each read, so a cert that expires while the gateway runs (e.g. a 90-day
 * `tailscale cert` never renewed) stops being advertised without a restart.
 */
export function coveredTlsCertSans(
  certs: readonly TlsCertCoverage[],
  now = Date.now(),
): TlsCertSans {
  const current = certs.filter((cert) => cert.validFromMs <= now && now < cert.validToMs);
  return {
    dnsNames: [...new Set(current.flatMap((cert) => cert.sans.dnsNames))],
    ipAddresses: [...new Set(current.flatMap((cert) => cert.sans.ipAddresses))],
  };
}

/** Extract DNS and IP Subject Alternative Names from a PEM-encoded X.509 certificate. */
export function extractCertSanEntries(certPem: Buffer | string): TlsCertSans {
  try {
    const x509 = new X509Certificate(certPem);
    return parseSubjectAltName(x509.subjectAltName ?? '');
  } catch {
    return { dnsNames: [], ipAddresses: [] };
  }
}

export function parseSubjectAltName(san: string): TlsCertSans {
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
