// tls-cert-sans.ts: X.509 SAN coverage shared by the gateway (pairing candidates) and the
// CLI (hosted connect links), so both advertise wss:// only for hosts a served cert covers.
import net from 'node:net';

import type { TlsCertSans } from '../rpc/gateway.js';

/** True when the DNS or IP SANs cover `hostOrIp` (supports single-label `*` wildcards). */
export function certSanCoversHost(san: TlsCertSans, hostOrIp: string): boolean {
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
