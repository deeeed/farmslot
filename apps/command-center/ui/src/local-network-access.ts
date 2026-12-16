// local-network-access.ts: Chrome Local Network Access (LNA) for the hosted Command
// Center. A public https page (https://farmslot.io/cc) opening wss:// to a private,
// loopback or Tailscale address needs the user's LNA permission; while it is
// unprompted, Chrome fails the socket (ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS)
// without asking. So before connecting we query the permission, and when it is not
// granted we wait for a user-gesture `fetch` probe that raises Chrome's native prompt.
// The checks load lazily (local-network-access-check.ts); only this gate is eager.

export type LocalNetworkAccessState =
  | 'granted'
  | 'prompt'
  | 'denied'
  | 'unsupported'
  | 'not-needed';

type HeldState = 'prompt' | 'denied';

const HOLDING: readonly string[] = ['checking', 'prompt', 'denied'];

const loadCheck = () => import('./local-network-access-check.js');

/**
 * Gate in front of the gateway socket, per candidate URL (Chrome scopes the permission per
 * address space, so a denied MagicDNS candidate may sit next to a granted localhost one).
 * `allows()` answers synchronously; the first time it sees a URL from an https page it
 * checks it lazily and calls `resume` once the answer is known.
 */
export class LocalNetworkAccessGate {
  readonly states = new Map<string, LocalNetworkAccessState | 'checking'>();
  /** Permitted candidates that failed to connect; the client clears it once connected. */
  readonly failures = new Set<string>();

  constructor(
    private readonly resume: () => void,
    /** The client's gateway candidate URLs, in failover order. */
    readonly candidates: () => readonly string[],
    readonly page: { protocol: string; hostname: string } = location,
  ) {}

  allows(wsUrl: string): boolean {
    if (this.page.protocol !== 'https:') return true;
    const state = this.states.get(wsUrl);
    if (state === undefined) {
      this.states.set(wsUrl, 'checking');
      void this.check(wsUrl);
      return false;
    }
    return !HOLDING.includes(state);
  }

  /** A permitted candidate failed to connect (e.g. loopback on another tailnet device). */
  failed(wsUrl: string): void {
    this.failures.add(wsUrl);
  }

  /**
   * The candidate to open now: `current` when permitted and not failed, else the first such
   * candidate (Chrome scopes LNA per address space, so a denied MagicDNS URL must not hide a
   * granted localhost one). When every permitted candidate failed, wait (null) for the user
   * while one still awaits permission; otherwise retry `current` as before.
   */
  choose(current: string, failover = true, candidates = this.candidates()): string | null {
    const open = (url: string) => this.allows(url) && !this.failures.has(url);
    const next = open(current) ? current : failover ? candidates.find(open) : undefined;
    if (next) return next;
    return this.held(candidates) || !this.allows(current) ? null : current;
  }

  /**
   * 'prompt'/'denied' when no candidate may connect and one awaits the user's decision (the
   * socket is held for it); null while a candidate is open or still being checked.
   */
  held(wsUrls = this.candidates()): HeldState | null {
    let held: HeldState | null = null;
    for (const url of wsUrls) {
      const state = this.allows(url)
        ? this.failures.has(url)
          ? 'failed'
          : 'open'
        : this.states.get(url);
      if (state === 'open' || state === 'checking') return null;
      if (state === 'prompt') held = 'prompt';
      else if (state === 'denied') held ??= 'denied';
    }
    return held;
  }

  /** Check `wsUrl` (after a user-gesture probe when `probe`); settles and resumes either way. */
  async check(wsUrl: string, probe = false): Promise<void> {
    try {
      await (await loadCheck()).checkLocalNetworkAccess(this, wsUrl, probe);
    } catch (error) {
      // A failed chunk load or permission query must not hold the socket forever: connect as
      // before this gate existed and let the socket report any real failure.
      console.warn(error);
      this.settle(wsUrl, 'unsupported');
    }
  }

  settle(wsUrl: string, state: LocalNetworkAccessState): void {
    this.states.set(wsUrl, state);
    this.resume();
  }
}
