/**
 * Where a typed password may travel: over TLS (wss://, or an https proxy the gateway trusts), or to
 * this machine. An address alone cannot prove a tunnel, so plain ws:// to any other host, a
 * Tailscale address included, is refused; Tailscale users serve wss:// (`farmslot certs setup` or
 * `tailscale serve`).
 */
export const PASSWORD_TRANSPORT_INSECURE = 'AUTH_TRANSPORT_INSECURE';

export function passwordTransportMessage(): string {
  return 'Password sign-in needs wss:// or this machine. Use a pairing code or token on this connection, or run `farmslot certs setup` for wss://.';
}

export interface ParsedPasswordTransportUrl {
  scheme: 'ws' | 'wss' | 'http' | 'https';
  host: string;
  port?: number;
  protected: boolean;
  canonicalUrl: string;
}

function parseIpv4Octets(value: string): [number, number, number, number] | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/u.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets as [number, number, number, number];
}

function parseIpv6Words(value: string): number[] | null {
  if (!value || value.includes(':::')) return null;
  const halves = value.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (!side) return [];
    const tokens = side.split(':');
    const words: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (!token) return null;
      if (token.includes('.')) {
        if (!allowIpv4Tail || i !== tokens.length - 1) return null;
        const octets = parseIpv4Octets(token);
        if (!octets) return null;
        words.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/iu.test(token)) return null;
      words.push(Number.parseInt(token, 16));
    }
    return words;
  };
  const left = parseSide(halves[0], halves.length === 1);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(halves[1], true);
  if (!right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isLoopbackIpv6(value: string): boolean {
  const words = parseIpv6Words(value);
  if (!words) return false;
  // ::1 (exact IPv6 loopback)
  if (
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0 &&
    words[6] === 0 &&
    words[7] === 1
  ) {
    return true;
  }
  // ::ffff:127.0.0.0/104 (IPv4-mapped IPv6 loopback)
  return (
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0xffff &&
    words[6] >> 8 === 127
  );
}

/** A host the password may reach over plain ws://: loopback only. */
export function passwordProtectedHost(host: string): boolean {
  const value = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, '');
  if (!value) return false;
  if (value === 'localhost') return true;
  const ipv4 = parseIpv4Octets(value);
  if (ipv4) return ipv4[0] === 127;
  return isLoopbackIpv6(value);
}

function parseStrictPort(portText: string): number | null {
  if (!/^[1-9]\d{0,4}$/u.test(portText)) return null;
  const port = Number(portText);
  return port >= 1 && port <= 65_535 ? port : null;
}

function isValidStrictHostname(host: string): boolean {
  if (!host || host.length > 253) return false;
  if (!/^[a-z0-9.-]+$/iu.test(host)) return false;
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) return false;
  const labels = host.split('.');
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu.test(label)) return false;
  }
  const lastLabel = labels[labels.length - 1];
  // Reject non-canonical numeric/hex/octal IPv4 shorthands (e.g. 0177.0.0.1, 2130706433, 127.0.0.999).
  if (/^(?:\d+|0x[0-9a-f]+)$/iu.test(lastLabel)) {
    return parseIpv4Octets(host) !== null;
  }
  return true;
}

/**
 * Strictly parses a WebSocket/HTTP URL without relying on React Native's regex-based `URL`
 * polyfill. Rejects userinfo (`@`), backslashes, control characters, whitespace, fragments,
 * percent-encoded hosts, and malformed IPv4/IPv6 authorities so the validated host always matches
 * what the native WebSocket client connects to.
 */
export function parsePasswordTransportUrl(url: string): ParsedPasswordTransportUrl | null {
  const trimmed = url.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\s\\#]/u.test(trimmed)) return null;

  const schemeMatch = /^(ws|wss|http|https):\/\//iu.exec(trimmed);
  if (!schemeMatch) return null;
  const scheme = schemeMatch[1].toLowerCase() as ParsedPasswordTransportUrl['scheme'];
  const rest = trimmed.slice(schemeMatch[0].length);

  const slashIdx = rest.indexOf('/');
  const queryIdx = rest.indexOf('?');
  const authorityEnd =
    slashIdx === -1 ? queryIdx : queryIdx === -1 ? slashIdx : Math.min(slashIdx, queryIdx);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  const pathAndQuery = authorityEnd === -1 ? '' : rest.slice(authorityEnd);
  if (!authority || authority.includes('@') || authority.includes('%')) return null;

  let host: string;
  let port: number | undefined;
  let canonicalAuthority: string;

  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    if (closeIdx <= 1) return null;
    const rawIpv6 = authority.slice(1, closeIdx).toLowerCase();
    if (!parseIpv6Words(rawIpv6)) return null;
    const after = authority.slice(closeIdx + 1);
    if (after !== '') {
      if (!after.startsWith(':')) return null;
      const parsedPort = parseStrictPort(after.slice(1));
      if (parsedPort === null) return null;
      port = parsedPort;
    }
    host = rawIpv6;
    canonicalAuthority = port !== undefined ? `[${host}]:${port}` : `[${host}]`;
  } else {
    if (authority.includes('[') || authority.includes(']')) return null;
    const firstColon = authority.indexOf(':');
    const lastColon = authority.lastIndexOf(':');
    if (firstColon !== lastColon) return null;
    const rawHost = (firstColon === -1 ? authority : authority.slice(0, firstColon)).toLowerCase();
    if (!isValidStrictHostname(rawHost)) return null;
    if (firstColon !== -1) {
      const parsedPort = parseStrictPort(authority.slice(firstColon + 1));
      if (parsedPort === null) return null;
      port = parsedPort;
    }
    host = rawHost;
    canonicalAuthority = port !== undefined ? `${host}:${port}` : host;
  }

  const isProtected = scheme === 'wss' || scheme === 'https' || passwordProtectedHost(host);
  return {
    scheme,
    host,
    ...(port !== undefined ? { port } : {}),
    protected: isProtected,
    canonicalUrl: `${scheme}://${canonicalAuthority}${pathAndQuery}`,
  };
}

/** The client check before a password leaves the device. The gateway checks again. */
export function passwordProtectedUrl(url: string): boolean {
  return parsePasswordTransportUrl(url)?.protected === true;
}
