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

/**
 * Gate in front of the gateway socket. `allows()` answers synchronously and, the first time
 * it sees a URL from an https page, checks it and calls `resume` once the answer is known.
 */
export class LocalNetworkAccessGate {
  private status: { url: string; state: LocalNetworkAccessState | 'checking' } | null = null;

  constructor(
    private readonly resume: () => void,
    private readonly page: { protocol: string; hostname: string } = location,
  ) {}

  /** 'prompt' or 'denied' while the socket is held back for a user decision, else null. */
  get blocked(): 'prompt' | 'denied' | null {
    const state = this.status?.state;
    return state === 'prompt' || state === 'denied' ? state : null;
  }

  allows(wsUrl: string): boolean {
    if (this.page.protocol !== 'https:') return true;
    if (this.status?.url === wsUrl) {
      return !['checking', 'prompt', 'denied'].includes(this.status.state);
    }
    this.status = { url: wsUrl, state: 'checking' };
    void this.refresh(wsUrl);
    return false;
  }

  private async refresh(wsUrl: string, probed = false): Promise<void> {
    const { localNetworkAccessState } = await import('./local-network-access-check.js');
    // Settings changes (site settings, a later prompt) re-run the gate.
    const state = await localNetworkAccessState(wsUrl, this.page, probed, () => {
      void this.refresh(wsUrl);
    });
    if (this.status !== null && this.status.url !== wsUrl) return;
    this.status = { url: wsUrl, state };
    this.resume();
  }

  /** From a click: probe the gateway so Chrome raises its LNA prompt, then re-check. */
  async request(wsUrl: string): Promise<void> {
    const { probeLocalNetwork } = await import('./local-network-access-check.js');
    await this.refresh(wsUrl, await probeLocalNetwork(wsUrl, this.page));
  }
}
