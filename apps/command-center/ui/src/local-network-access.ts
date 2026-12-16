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

  constructor(
    private readonly resume: () => void,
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

  /**
   * The candidate to open now: `current` when allowed, else the first allowed fallback (Chrome
   * scopes LNA per address space, so a denied MagicDNS URL must not hide a granted localhost
   * one); null while every candidate is held or still being checked.
   */
  choose(current: string, fallbacks: readonly string[]): string | null {
    if (this.allows(current)) return current;
    return fallbacks.find((url) => this.allows(url)) ?? null;
  }

  /**
   * 'prompt'/'denied' when every candidate is answered and none may connect (the socket is
   * held for a user decision); null while any candidate is allowed or still being checked.
   */
  held(wsUrls: readonly string[]): HeldState | null {
    const states = wsUrls.map((url) => (this.allows(url) ? 'open' : this.states.get(url)));
    if (states.some((state) => state === 'open' || state === 'checking')) return null;
    return states.includes('prompt') ? 'prompt' : 'denied';
  }

  /** Check `wsUrl` (after a user-gesture probe when `probe`); settles and resumes either way. */
  async check(wsUrl: string, probe = false): Promise<void> {
    try {
      await (await loadCheck()).checkLocalNetworkAccess(this, wsUrl, probe);
    } catch (error) {
      // A failed chunk load or permission query must not hold the socket forever: connect as
      // before this gate existed and let the socket report any real failure.
      console.warn('[lna]', error);
      this.settle(wsUrl, 'unsupported');
    }
  }

  settle(wsUrl: string, state: LocalNetworkAccessState): void {
    this.states.set(wsUrl, state);
    this.resume();
  }

  /** From a click: raise Chrome's LNA prompt for a held candidate, then re-check it. */
  async request(wsUrls: readonly string[]): Promise<void> {
    await (await loadCheck()).requestLocalNetworkAccess(this, wsUrls);
  }
}
