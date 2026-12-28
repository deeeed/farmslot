import {
  GATEWAY_CANDIDATES_STORAGE_KEY,
  GATEWAY_PASSWORD_STORAGE_KEY,
  GATEWAY_SESSION_EXPIRY_STORAGE_KEY,
  GATEWAY_SIGNED_OUT_STORAGE_KEY,
  GATEWAY_SOURCE_STORAGE_KEY,
  GATEWAY_TOKEN_STORAGE_KEY,
  GATEWAY_URL_STORAGE_KEY,
  type GatewayConnectionSource,
  replaceStoredGatewayAuthForHttp,
} from './gateway-url.js';

/** The gateway that the browser-wide keys below belong to. */
export const GATEWAY_STATE_OWNER_KEY = 'farmslot.gateway.state-owner';
const PARKED_STATE_PREFIX = 'farmslot.gateway.state:';

/**
 * Keys older code keeps once per browser although their values mean something on one gateway only:
 * its service credential, its sign-out marker, and the sessions, slots and runs opened in panes.
 * Device sessions, drafts and cached reads already carry the gateway in their key.
 */
const GATEWAY_BOUND_KEYS = [
  GATEWAY_TOKEN_STORAGE_KEY,
  GATEWAY_SIGNED_OUT_STORAGE_KEY,
  GATEWAY_SESSION_EXPIRY_STORAGE_KEY,
  'farmslot:personal-scope',
  'farmslot:pr-mine-scope',
  'farmslot:split-view:slots',
  'farmslot:split-view:run-panes',
  'farmslot:split-view:worker-panes',
  'farmslot:split-view:native-panes',
  'farmslot:split-view:session-tints:v1',
  'farmslot:terminal-watchlist:v1',
] as const;

/** The gateway this document was opened for. */
let documentOwner: string | null = null;

function readParked(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return {};
    return Object.fromEntries(
      Object.entries(value).filter((entry): entry is [string, string] => {
        const [key, saved] = entry;
        return GATEWAY_BOUND_KEYS.some((bound) => bound === key) && typeof saved === 'string';
      }),
    );
  } catch {
    // An unreadable copy counts as none: the person signs in to that gateway again.
    return {};
  }
}

/** Runs `change`; when the browser refuses a write, puts back every value it had replaced. */
export function changeStorage(change: (set: (key: string, value: string | null) => void) => void) {
  const replaced = new Map<string, string | null>();
  const write = (key: string, value: string | null) => {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  };
  try {
    change((key, value) => {
      if (!replaced.has(key)) replaced.set(key, localStorage.getItem(key));
      write(key, value);
    });
  } catch (error) {
    // Removals first, so the restored values fit in the space they had.
    for (const [key, value] of replaced) if (value === null) write(key, null);
    for (const [key, value] of replaced) if (value !== null) write(key, value);
    throw error;
  }
}

/**
 * Puts the current gateway's own values away and brings back those of the gateway at `selected`,
 * in one step. `addresses` are the ones known to be that gateway: only one of them holds its
 * values, and a record found under any other address stays where it is.
 */
export function exchangeGatewayState(
  owner: string | null,
  selected: string,
  addresses: readonly string[],
  set: (key: string, value: string | null) => void,
): void {
  const leaving: Record<string, string> = {};
  for (const key of GATEWAY_BOUND_KEYS) {
    const value = localStorage.getItem(key);
    if (value !== null) leaving[key] = value;
    set(key, null);
  }
  // A password an older build stored is never copied: that gateway asks for it again.
  set(GATEWAY_PASSWORD_STORAGE_KEY, null);
  if (owner !== null && Object.keys(leaving).length)
    set(PARKED_STATE_PREFIX + owner, JSON.stringify(leaving));
  const holder = addresses.find((url) => localStorage.getItem(PARKED_STATE_PREFIX + url) !== null);
  if (holder) {
    const parked = readParked(localStorage.getItem(PARKED_STATE_PREFIX + holder));
    for (const [key, value] of Object.entries(parked)) set(key, value);
    set(PARKED_STATE_PREFIX + holder, null);
  }
  set(GATEWAY_STATE_OWNER_KEY, selected);
}

export function forgetParkedState(
  urls: readonly string[],
  set: (key: string, value: string | null) => void,
): void {
  for (const url of urls) set(PARKED_STATE_PREFIX + url, null);
}

export function gatewayStateOwner(): string | null {
  return localStorage.getItem(GATEWAY_STATE_OWNER_KEY);
}

/** Remembers which gateway this document serves; a later change of owner came from another tab. */
export function claimGatewayState(url: string): void {
  if (gatewayStateOwner() !== url) localStorage.setItem(GATEWAY_STATE_OWNER_KEY, url);
  documentOwner = url;
}

/** False once another tab switched gateways: this document must not write what it knows. */
export function documentOwnsGatewayState(): boolean {
  return documentOwner === null || gatewayStateOwner() === documentOwner;
}

/** Saves the endpoint this browser selected, with every address the same gateway answers on. */
export function persistGatewaySelection(
  url: string,
  urls: readonly string[],
  source: GatewayConnectionSource,
): void {
  if (source === 'implicit' || !documentOwnsGatewayState()) return;
  localStorage.setItem(GATEWAY_URL_STORAGE_KEY, url);
  localStorage.setItem(GATEWAY_CANDIDATES_STORAGE_KEY, JSON.stringify(urls));
  localStorage.setItem(GATEWAY_SOURCE_STORAGE_KEY, 'stored');
  // A sign-in keeps only the address that issued it; the state moves with it.
  if (documentOwner !== null && !urls.includes(documentOwner)) claimGatewayState(url);
}

/** Replaces the browser's saved service credential, unless another tab moved to another gateway. */
export function saveGatewayCredential(auth: { token?: string; password?: string }): void {
  if (documentOwnsGatewayState()) replaceStoredGatewayAuthForHttp(auth);
}
