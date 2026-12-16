// local-network-access.ts: Chrome Local Network Access (LNA) for the hosted Command
// Center. A public https page (https://farmslot.io/cc) opening wss:// to a private,
// loopback or Tailscale address needs the user's LNA permission; while it is
// unprompted, Chrome fails the socket (ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS)
// without asking. So before connecting we query the permission, and when it is not
// granted we wait for a user-gesture `fetch` probe that raises Chrome's native prompt.
import { gatewayWebSocketToHttpOrigin } from './gateway-url.js';

export type LocalAddressSpace = 'loopback' | 'local';
export type LocalNetworkAccessState = 'granted' | 'prompt' | 'denied' | 'unsupported';

interface PageLocation {
  protocol: string;
  hostname: string;
}

const PRIVATE_IPV4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/;
const TAILSCALE_CGNAT = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;

/** Address space of a host by name/literal, or null when it is (or may be) public. */
export function hostAddressSpace(hostname: string): LocalAddressSpace | null {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1') return 'loopback';
  if (/^127\./.test(host)) return 'loopback';
  if (PRIVATE_IPV4.test(host) || TAILSCALE_CGNAT.test(host)) return 'local';
  if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) return 'local';
  // MagicDNS names resolve to the tailnet's 100.64/10 addresses; mDNS names to the LAN.
  if (host.endsWith('.ts.net') || host.endsWith('.local')) return 'local';
  return null;
}

/**
 * The address space a gateway socket targets when it crosses from a public https page
 * into a more private network (the only case Chrome gates), else null.
 */
export function localNetworkTarget(wsUrl: string, page: PageLocation): LocalAddressSpace | null {
  if (page.protocol !== 'https:' || hostAddressSpace(page.hostname) !== null) return null;
  try {
    return hostAddressSpace(new URL(wsUrl).hostname);
  } catch {
    // Malformed URLs fail at WebSocket construction with their own error.
    return null;
  }
}

// Chrome's permission name has moved between releases; the first one it knows wins.
function permissionNames(space: LocalAddressSpace): string[] {
  return [space === 'loopback' ? 'loopback-network' : 'local-network', 'local-network-access'];
}

async function queryPermission(space: LocalAddressSpace): Promise<PermissionStatus | null> {
  const permissions = typeof navigator === 'undefined' ? undefined : navigator.permissions;
  if (!permissions) return null;
  for (const name of permissionNames(space)) {
    try {
      // Reflect.apply: these names are not in lib.dom's PermissionName union yet.
      const status: unknown = await Reflect.apply(permissions.query, permissions, [{ name }]);
      if (status instanceof PermissionStatus) return status;
    } catch (error) {
      // TypeError: this browser does not know the name; try the next one.
      if (!(error instanceof TypeError)) throw error;
    }
  }
  return null;
}

function stateOf(status: PermissionStatus | null): LocalNetworkAccessState {
  if (!status) return 'unsupported';
  return status.state === 'granted' || status.state === 'denied' ? status.state : 'prompt';
}

interface LocalNetworkRequestInit extends RequestInit {
  /** Chrome LNA: declares the private target so the permission prompt can show. */
  targetAddressSpace?: LocalAddressSpace;
}

/**
 * Gate in front of the gateway socket. `allows()` answers synchronously and, the first
 * time it sees a target space, queries the permission and calls `resume` once known.
 */
export class LocalNetworkAccessGate {
  private status: { space: LocalAddressSpace; state: LocalNetworkAccessState | 'checking' } | null =
    null;

  constructor(
    private readonly resume: () => void,
    private readonly page: PageLocation = location,
  ) {}

  /** 'prompt' or 'denied' while the socket is held back for a user decision, else null. */
  get blocked(): 'prompt' | 'denied' | null {
    const state = this.status?.state;
    return state === 'prompt' || state === 'denied' ? state : null;
  }

  allows(wsUrl: string): boolean {
    const space = localNetworkTarget(wsUrl, this.page);
    if (!space) return true;
    if (this.status?.space === space) {
      return this.status.state === 'granted' || this.status.state === 'unsupported';
    }
    this.status = { space, state: 'checking' };
    void this.refresh(space);
    return false;
  }

  private async refresh(space: LocalAddressSpace, probed = false): Promise<void> {
    const permission = await queryPermission(space);
    // Settings changes (site settings, a later prompt) re-run the gate.
    permission?.addEventListener('change', () => void this.refresh(space), { once: true });
    const state = stateOf(permission);
    if (this.status !== null && this.status.space !== space) return;
    this.status = { space, state: probed && state === 'unsupported' ? 'granted' : state };
    this.resume();
  }

  /**
   * Call from a click handler: a private-network fetch of the gateway's `/health` raises
   * Chrome's native Local Network Access prompt, then the gate re-checks and resumes.
   */
  async request(wsUrl: string): Promise<void> {
    const space = localNetworkTarget(wsUrl, this.page);
    if (!space) return;
    const init: LocalNetworkRequestInit = {
      mode: 'no-cors',
      cache: 'no-store',
      targetAddressSpace: space,
    };
    let reached = false;
    try {
      await fetch(`${gatewayWebSocketToHttpOrigin(wsUrl)}/health`, init);
      reached = true;
    } catch (error) {
      // TypeError = denied or unreachable: the permission query below tells which.
      if (!(error instanceof TypeError)) throw error;
    }
    await this.refresh(space, reached);
  }
}
