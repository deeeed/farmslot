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

/** A host the password may reach over plain ws://: loopback only. */
export function passwordProtectedHost(host: string): boolean {
  const value = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, '')
    .replace(/^::ffff:/u, '');
  return (
    value === 'localhost' || value === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(value)
  );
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
