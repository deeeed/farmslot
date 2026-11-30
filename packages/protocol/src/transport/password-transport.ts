/**
 * Where a typed password may travel. TLS (wss://, https proxy) encrypts it; a loopback peer never
 * leaves the machine; a Tailscale peer (100.64.0.0/10, fd7a:115c:a1e0::/48, *.ts.net) rides
 * WireGuard. Plain ws:// over a LAN address offers none of these.
 */
export const PASSWORD_TRANSPORT_INSECURE = 'AUTH_TRANSPORT_INSECURE';

export function passwordTransportMessage(): string {
  return 'Password sign-in needs wss://, a Tailscale address or this machine. Use a pairing code or token on this connection, or run `farmslot certs setup` for wss://.';
}

/** A host the password may reach over plain ws://. */
export function passwordProtectedHost(host: string): boolean {
  const value = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, '')
    .replace(/^::ffff:/u, '');
  if (value === 'localhost' || value === '::1' || value.endsWith('.ts.net')) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/u.exec(value);
  if (ipv4) {
    const first = Number(ipv4[1]);
    const second = Number(ipv4[2]);
    return first === 127 || (first === 100 && second >= 64 && second <= 127);
  }
  return /^fd7a:115c:a1e0:/u.test(value);
}

/** The client check before a password leaves the device. The gateway checks again. */
export function passwordProtectedUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
  if (parsed.protocol === 'wss:' || parsed.protocol === 'https:') return true;
  return (
    (parsed.protocol === 'ws:' || parsed.protocol === 'http:') &&
    passwordProtectedHost(parsed.hostname)
  );
}
