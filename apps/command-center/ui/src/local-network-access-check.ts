// local-network-access-check.ts: the lazily loaded Local Network Access gate behind the
// eager facade in local-network-access.ts: candidate selection, address classification, the
// Permissions API query and the user-gesture probe. Lazy so cold start carries only the facade.
import { gatewayWebSocketToHttpOrigin } from './gateway-url.js';
import type { HeldState, LocalNetworkAccessState } from './local-network-access.js';

export type LocalAddressSpace = 'loopback' | 'local';

export interface PageLocation {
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
 * Permission state for a socket to `wsUrl` ('not-needed' unless a public https page targets a
 * private address). `onChange` fires once when the user later changes the permission.
 * `probed`: a probe already reached the gateway, so a browser without the API is 'granted'.
 */
const watchedPermissions = new Set<PermissionStatus>();

export async function localNetworkAccessState(
  wsUrl: string,
  page: PageLocation,
  probed: boolean,
  onChange: () => void,
): Promise<LocalNetworkAccessState> {
  const space = localNetworkTarget(wsUrl, page);
  if (!space) return 'not-needed';
  const permission = await queryPermission(space);
  if (permission) {
    // Keep the status referenced until it fires: an unreferenced PermissionStatus can be
    // collected and its change listener lost, leaving a held socket that never resumes.
    watchedPermissions.add(permission);
    permission.addEventListener(
      'change',
      () => {
        watchedPermissions.delete(permission);
        onChange();
      },
      { once: true },
    );
  }
  const state = stateOf(permission);
  return probed && state === 'unsupported' ? 'granted' : state;
}

/**
 * Call from a click handler: a private-network fetch of the gateway's `/health` raises
 * Chrome's native Local Network Access prompt. True when the gateway answered.
 */
export async function probeLocalNetwork(wsUrl: string, page: PageLocation): Promise<boolean> {
  const space = localNetworkTarget(wsUrl, page);
  if (!space) return false;
  const init: LocalNetworkRequestInit = {
    mode: 'no-cors',
    cache: 'no-store',
    targetAddressSpace: space,
  };
  try {
    await fetch(`${gatewayWebSocketToHttpOrigin(wsUrl)}/health`, init);
    return true;
  } catch (error) {
    // TypeError = denied or unreachable: the permission query that follows tells which.
    if (!(error instanceof TypeError)) throw error;
    return false;
  }
}

/**
 * The gate's lazy half: optionally probe (raising Chrome's prompt from the click), read the
 * permission, settle the gate, and re-check once if the user later changes the permission.
 */
export async function checkLocalNetworkAccess(
  gate: CandidateGate,
  wsUrl: string,
  probe: boolean,
): Promise<void> {
  const reached = probe ? await probeLocalNetwork(wsUrl, gate.page) : false;
  const state = await localNetworkAccessState(wsUrl, gate.page, reached, () => {
    void gate.check(wsUrl);
  });
  // Held for the user: register the prompt element the shell, onboarding and Doctor render
  // (loaded here, not eagerly, to keep it out of the cold-start bundle).
  if (state === 'prompt' || state === 'denied') {
    await import('./components/shared/local-network-access-prompt.js');
  }
  gate.settle(wsUrl, state);
}

/**
 * From a click: probe a candidate still awaiting the user's answer (else the first) so Chrome
 * raises its LNA prompt for that address space, then re-check it.
 */
export function requestLocalNetworkAccess(
  gate: CandidateGate,
  wsUrls: readonly string[] = gate.candidates(),
): Promise<void> {
  const target = wsUrls.find((url) => gate.states.get(url) === 'prompt') ?? wsUrls[0];
  return target ? gate.check(target, true) : Promise.resolve();
}

const HOLDING: readonly string[] = ['checking', 'prompt', 'denied'];

/**
 * Gate in front of the gateway socket, per candidate URL (Chrome scopes the permission per
 * address space, so a denied MagicDNS candidate may sit next to a granted localhost one).
 * `allows()` answers synchronously; the first time it sees a URL from an https page it
 * checks it lazily and calls `resume` once the answer is known. Loaded lazily, only on https
 * pages, behind the eager `LocalNetworkAccessGate` facade.
 */
export class CandidateGate {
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

  /** A permitted candidate's socket failed (e.g. loopback on another tailnet device). */
  failed(wsUrl: string): void {
    // Only a gated (https) page tracks failures; elsewhere candidate order stays as before.
    if (this.page.protocol === 'https:') this.failures.add(wsUrl);
  }

  /**
   * The candidate to open now: `current` when permitted and not failed, else the first such
   * candidate (Chrome scopes LNA per address space, so a denied MagicDNS URL must not hide a
   * granted localhost one). Failed permitted candidates are still retried (a gateway restart
   * must reconnect on its own); null only while no candidate is permitted at all, which is
   * also when auto-reconnect stops.
   */
  choose(current: string, failover = true, candidates = this.candidates()): string | null {
    let retry: string | null = null;
    for (const url of [current, ...(failover ? candidates : [])]) {
      if (!this.allows(url)) continue;
      if (!this.failures.has(url)) return url;
      retry ??= url;
    }
    return retry;
  }

  /**
   * The permission action for the UI, separate from retrying: 'prompt'/'denied' when a
   * candidate awaits the user's decision and every permitted candidate has failed (or none
   * exists); null while a candidate is open or still being checked.
   */
  held(wsUrls = this.candidates()): HeldState | null {
    const states = wsUrls.map((url) =>
      this.allows(url) ? (this.failures.has(url) ? 'failed' : 'open') : this.states.get(url),
    );
    if (states.some((state) => state === 'open' || state === 'checking')) return null;
    return states.includes('prompt') ? 'prompt' : states.includes('denied') ? 'denied' : null;
  }

  /** Check `wsUrl` (after a user-gesture probe when `probe`); settles and resumes either way. */
  async check(wsUrl: string, probe = false): Promise<void> {
    try {
      await checkLocalNetworkAccess(this, wsUrl, probe);
    } catch (error) {
      // A failed permission query must not hold the socket forever: connect as before this
      // gate existed and let the socket report any real failure.
      console.warn('[lna]', error);
      this.settle(wsUrl, 'unsupported');
    }
  }

  settle(wsUrl: string, state: LocalNetworkAccessState): void {
    this.states.set(wsUrl, state);
    this.resume();
  }
}
