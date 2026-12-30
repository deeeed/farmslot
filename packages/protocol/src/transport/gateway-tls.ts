// gateway-tls.ts — shared transport constant for the gateway's optional TLS
// (wss://) listener. Homed in the protocol so the gateway daemon
// (services/gateway) and the CLI (packages/cli) share one source of truth for
// the port instead of each hard-coding the literal.

/**
 * Default port the gateway serves wss:// (and https `/health`) on when TLS is
 * configured. Distinct from the plaintext ws:// port (7777) so both transports
 * can coexist on one daemon. Overridable via FARMSLOT_GATEWAY_TLS_PORT.
 */
export const DEFAULT_GATEWAY_TLS_PORT = 7778;

/**
 * TLS port derived from the plaintext gateway port: `port + 1` (7777 keeps 7778), so a
 * gateway on `--port 17890` serves wss:// on 17891 instead of colliding on a fixed 7778.
 */
export function deriveGatewayTlsPort(port: number): number {
  return port + 1;
}

/**
 * What to say about a gateway that offers only `ws://` on every network interface, or null when
 * it does not. Tokens and terminal traffic then cross the LAN in clear text.
 */
export function plaintextExposureWarning(listen: {
  host: string;
  port: number;
  tlsPort?: number;
}): { detail: string; hint: string } | null {
  if (!['0.0.0.0', '::', '[::]'].includes(listen.host) || listen.tlsPort !== undefined) return null;
  return {
    detail: `ws://${listen.host}:${listen.port} is open on every network interface without TLS: credentials and terminal traffic cross the network in clear text`,
    hint: 'Bind one trusted interface with GATEWAY_HOST=<tailscale-ip> (farmslot gateway install --host <tailscale-ip>), or run farmslot certs setup to add wss://',
  };
}
