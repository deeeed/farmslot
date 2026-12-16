// tailscale-cli.ts: where the Tailscale CLI lives, shared by the gateway (pairing) and the
// CLI (`farmslot up` / `certs setup`). PATH first, then the macOS app bundle binary.
const MACOS_TAILSCALE_BINARY = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

/** Binaries to try in order; callers move to the next one only on ENOENT. */
export function tailscaleBinaryCandidates(platform: NodeJS.Platform = process.platform): string[] {
  return platform === 'darwin' ? ['tailscale', MACOS_TAILSCALE_BINARY] : ['tailscale'];
}

/** True for the spawn error a missing binary raises (try the next candidate). */
export function isMissingBinaryError(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
}
