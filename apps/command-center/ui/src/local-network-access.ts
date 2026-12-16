// local-network-access.ts: Chrome Local Network Access (LNA) for the hosted Command
// Center. A public https page (https://farmslot.io/cc) opening wss:// to a private,
// loopback or Tailscale address needs the user's LNA permission; while it is
// unprompted, Chrome fails the socket (ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS)
// without asking. So before connecting we query the permission, and when it is not
// granted we wait for a user-gesture `fetch` probe that raises Chrome's native prompt.
// The gate itself loads lazily (local-network-access-check.ts) and only on https pages;
// this eager facade is all a plain http page ever runs.

import type { CandidateGate } from './local-network-access-check.js';

export type LocalNetworkAccessState =
  | 'granted'
  | 'prompt'
  | 'denied'
  | 'unsupported'
  | 'not-needed';

export type HeldState = 'prompt' | 'denied';

/**
 * Eager facade over the lazy `CandidateGate`. A plain http page (local UI, LAN-served CC) never
 * crosses into a more private network, so it connects to `current` without loading anything.
 * An https page loads the gate once and holds the socket (null) until it is ready.
 */
export class LocalNetworkAccessGate {
  /** The loaded gate (https pages only); the client records failures on it directly. */
  gate?: CandidateGate;
  private loading?: Promise<CandidateGate | undefined>;
  private broken = false;

  constructor(
    private readonly resume: () => void,
    private readonly candidates: () => readonly string[],
    private readonly page: { protocol: string; hostname: string } = location,
  ) {}

  /** `CandidateGate.choose()` once loaded; the current URL on http; null while loading. */
  choose(current: string, failover = true): string | null {
    if (this.page.protocol !== 'https:' || this.broken) return current;
    if (this.gate) return this.gate.choose(current, failover);
    void this.load().then(() => this.resume());
    return null;
  }

  /** The UI permission action (`CandidateGate.held()`); null until the gate has loaded. */
  held(): HeldState | null {
    return this.gate ? this.gate.held() : null;
  }

  /** Loads the gate once (without resuming). A failed chunk load disables gating for good. */
  load(): Promise<CandidateGate | undefined> {
    this.loading ??= import('./local-network-access-check.js').then(
      (check) => (this.gate = new check.CandidateGate(this.resume, this.candidates, this.page)),
      (error: unknown) => {
        // Connect as before this gate existed and let the socket report any real failure.
        console.warn('[lna]', error);
        this.broken = true;
        return undefined;
      },
    );
    return this.loading;
  }
}
