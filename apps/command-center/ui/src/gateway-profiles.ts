import { resourceIdentityStorageKey } from '@farmslot/local-store';

import {
  isStaticHostedBundle,
  resolveBrowserGatewayConnection,
} from './browser-gateway-connection.js';
import { isDesktopClient } from './desktop-connection.js';
import {
  changeStorage,
  claimGatewayState,
  exchangeGatewayState,
  forgetParkedState,
  GATEWAY_STATE_OWNER_KEY,
  gatewayStateOwner,
} from './gateway-state-scope.js';
import {
  GATEWAY_CANDIDATES_STORAGE_KEY,
  GATEWAY_SOURCE_STORAGE_KEY,
  GATEWAY_URL_STORAGE_KEY,
  isInsecureWebSocketBlocked,
  normalizeGatewayWebSocketUrl,
  resolveGatewayWebSocketUrl,
} from './gateway-url.js';
import { forgetPersonSession } from './person-session-storage.js';

/** A saved gateway as the switcher shows it. It never carries a credential. */
export interface GatewayProfile {
  id: string;
  name: string;
  url: string;
}

export interface GatewayProfileList {
  activeProfileId: string | null;
  profiles: GatewayProfile[];
  /** Gateways that other windows of the Desktop app are on. */
  openProfileIds?: string[];
}

/** What the switcher needs from the browser's storage or from the Desktop app. */
export interface GatewayProfileStore {
  list(): Promise<GatewayProfileList>;
  add(name: string, url: string): Promise<void>;
  rename(id: string, name: string): Promise<void>;
  remove(id: string): Promise<void>;
  /** Makes the gateway current for the next document; the caller then opens that document. */
  activate(id: string): Promise<void>;
  /** Opens the gateway beside this one, or shows its window. Only the Desktop app can. */
  openWindow?(id: string): Promise<void>;
}

/** `id` is the address: a browser keeps one device session per address, so one profile each. */
interface SavedProfile extends GatewayProfile {
  /** Every address the same gateway answers on, when a connect link named several. */
  candidates?: string[];
}

export const GATEWAY_PROFILES_KEY = 'farmslot.gateway.profiles';
const MAX_NAME_LENGTH = 80;

const addresses = (profile: SavedProfile): string[] => [
  ...new Set([profile.url, ...(profile.candidates ?? [])]),
];

function profileName(value: string): string {
  const name = value.trim();
  if (!name || name.length > MAX_NAME_LENGTH)
    throw new Error(`Enter a gateway name of up to ${MAX_NAME_LENGTH} characters.`);
  return name;
}

function profileUrl(value: string): string {
  const raw = value.trim();
  if (!URL.canParse(raw)) throw new Error('Enter a gateway address such as wss://host/ws.');
  const { username, password, search, hash } = new URL(raw);
  if (username || password || search || hash)
    throw new Error('Enter the address without credentials, query parameters, or a fragment.');
  const url = normalizeGatewayWebSocketUrl(raw);
  if (isInsecureWebSocketBlocked(url, location))
    throw new Error('This page is served over HTTPS, so the gateway address must use wss://.');
  return url;
}

function isSavedProfile(value: unknown): value is SavedProfile {
  if (!value || typeof value !== 'object') return false;
  if (!('id' in value) || !('name' in value) || !('url' in value)) return false;
  const candidates = 'candidates' in value ? value.candidates : [];
  return (
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.url === 'string' &&
    URL.canParse(value.url) &&
    Array.isArray(candidates) &&
    candidates.every((url) => typeof url === 'string')
  );
}

function readSaved(): SavedProfile[] {
  const raw = localStorage.getItem(GATEWAY_PROFILES_KEY);
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter(isSavedProfile) : [];
  } catch {
    // An unreadable list counts as empty; the current gateway is still listed from its own keys.
    return [];
  }
}

function savedProfile(name: string, urls: readonly string[]): SavedProfile {
  const url = urls[0];
  return { id: url, name, url, ...(urls.length > 1 ? { candidates: [...urls] } : {}) };
}

const defaultName = (url: string): string => new URL(url).host.slice(0, MAX_NAME_LENGTH);

const matching = (profiles: readonly SavedProfile[], urls: readonly string[]) =>
  profiles.find((profile) => addresses(profile).some((url) => urls.includes(url)));

/** The addresses of the gateway this browser is on; none on a static host before one is chosen. */
function currentUrls(): string[] {
  const { urls, source } = resolveBrowserGatewayConnection();
  return !isDesktopClient() && source === 'implicit' && isStaticHostedBundle() ? [] : urls;
}

/** The saved list with the current gateway in it, which a single-gateway browser never saved. */
function withCurrent(): { active: SavedProfile | null; profiles: SavedProfile[] } {
  const saved = readSaved();
  const urls = currentUrls();
  if (urls.length === 0) return { active: null, profiles: saved };
  const known = matching(saved, urls);
  if (known) return { active: known, profiles: saved };
  const active = savedProfile(defaultName(urls[0]), urls);
  return { active, profiles: [active, ...saved] };
}

function saveProfiles(profiles: readonly SavedProfile[]): void {
  localStorage.setItem(GATEWAY_PROFILES_KEY, JSON.stringify(profiles));
}

type StorageSet = (key: string, value: string | null) => void;

function selectAddresses(urls: readonly string[], set: StorageSet): void {
  set(GATEWAY_URL_STORAGE_KEY, urls[0]);
  set(GATEWAY_CANDIDATES_STORAGE_KEY, JSON.stringify(urls));
  set(GATEWAY_SOURCE_STORAGE_KEY, 'stored');
}

/** Drops everything this browser kept for a gateway that was removed from the saved list. */
function forgetGateway(urls: string[], set: StorageSet): void {
  forgetParkedState(urls, set);
  forgetPersonSession(urls, set);
  for (const url of urls) set(resourceIdentityStorageKey(url), null);
}

/**
 * Runs before the gateway client exists. When this document opens another gateway than the last
 * one (a connect link, the connect form, Desktop settings), the previous gateway's credential and
 * open panes are put away first, so the client can only find what belongs to its own gateway.
 */
export function openGatewayState(): void {
  if (currentUrls().length === 0) return;
  const { urls, source } = resolveBrowserGatewayConnection();
  const desktop = isDesktopClient();
  const stored = desktop ? null : localStorage.getItem(GATEWAY_URL_STORAGE_KEY);
  let owner = gatewayStateOwner();
  if (!owner && !desktop) {
    // First start of a build that records the owner.
    if (stored && URL.canParse(stored)) owner = normalizeGatewayWebSocketUrl(stored);
    else if (source === 'hosted' && !isStaticHostedBundle())
      owner = resolveGatewayWebSocketUrl(undefined, {
        host: location.host,
        protocol: location.protocol,
      });
  }
  // A page's own gateway may move, such as to another dev port, without being another gateway.
  if (!owner || urls.includes(owner) || source === 'implicit') {
    claimGatewayState(owner && urls.includes(owner) ? owner : urls[0]);
    return;
  }
  const previous = owner;
  changeStorage((set) => {
    if (!desktop) {
      // Keep the gateway being left in the list, so its saved state stays visible and removable.
      const saved = readSaved();
      if (!matching(saved, [previous]))
        set(
          GATEWAY_PROFILES_KEY,
          JSON.stringify([...saved, savedProfile(defaultName(previous), [previous])]),
        );
    }
    // A link can claim that unrelated addresses are one gateway. The client offers its credential
    // to each of them, so one comes back only when a saved gateway already has them all.
    const known =
      urls.length === 1 ||
      readSaved().some((profile) => urls.every((url) => addresses(profile).includes(url)));
    exchangeGatewayState(previous, urls[0], known ? urls : [], set);
    // With the state, so another tab that follows this one resolves the same gateway.
    if (!desktop) selectAddresses(urls, set);
  });
  claimGatewayState(urls[0]);
}

/** Calls `leave` when another tab of this browser switched to another gateway. */
export function onGatewaySwitchedElsewhere(leave: () => void): void {
  const urls = currentUrls();
  window.addEventListener('storage', (event) => {
    if (event.key !== GATEWAY_STATE_OWNER_KEY || !event.newValue) return;
    if (urls.includes(event.newValue)) claimGatewayState(event.newValue);
    else leave();
  });
}

export const browserGatewayProfiles: GatewayProfileStore = {
  async list() {
    const { active, profiles } = withCurrent();
    return {
      activeProfileId: active?.id ?? null,
      profiles: profiles.map(({ id, name, url }) => ({ id, name, url })),
    };
  },
  async add(name, address) {
    const added = savedProfile(profileName(name), [profileUrl(address)]);
    const { profiles } = withCurrent();
    const existing = matching(profiles, [added.url]);
    if (existing) throw new Error(`This gateway is already saved as ${existing.name}.`);
    saveProfiles([...profiles, added]);
  },
  async rename(id, name) {
    const next = profileName(name);
    saveProfiles(
      withCurrent().profiles.map((profile) =>
        profile.id === id ? { ...profile, name: next } : profile,
      ),
    );
  },
  async remove(id) {
    const { active, profiles } = withCurrent();
    if (id === active?.id) throw new Error('Switch to another gateway before removing this one.');
    const removed = profiles.find((profile) => profile.id === id);
    if (!removed) return;
    changeStorage((set) => {
      set(GATEWAY_PROFILES_KEY, JSON.stringify(profiles.filter((profile) => profile !== removed)));
      forgetGateway(addresses(removed), set);
    });
  },
  async activate(id) {
    const { active, profiles } = withCurrent();
    const target = profiles.find((profile) => profile.id === id);
    if (!target) throw new Error('That gateway is no longer saved.');
    if (target.id === active?.id) return;
    const urls = addresses(target);
    changeStorage((set) => {
      set(GATEWAY_PROFILES_KEY, JSON.stringify(profiles));
      // The address changes in the same step as the credential, so no reader sees a mix.
      exchangeGatewayState(gatewayStateOwner() ?? active?.url ?? null, urls[0], urls, set);
      selectAddresses(urls, set);
    });
  },
};

/** The Desktop app's encrypted profiles; undefined in an app too old to have them. */
function desktopGatewayProfiles(): GatewayProfileStore | undefined {
  const bridge = window.farmslotDesktop;
  const { listProfiles, saveProfile, renameProfile, deleteProfile, switchProfile } = bridge ?? {};
  if (!listProfiles || !saveProfile || !renameProfile || !deleteProfile || !switchProfile)
    return undefined;
  return {
    list: () => listProfiles(),
    add: async (name, url) => {
      await saveProfile({ name: profileName(name), url: profileUrl(url) });
    },
    rename: (id, name) => renameProfile(id, profileName(name)),
    remove: async (id) => {
      const removed = (await listProfiles()).profiles.find((profile) => profile.id === id);
      await deleteProfile(id);
      if (removed) changeStorage((set) => forgetGateway([removed.url], set));
    },
    activate: (id) => switchProfile(id),
    openWindow: bridge?.openProfileWindow,
  };
}

/** Undefined where the page cannot choose its gateway: a build with a fixed one, or an old app. */
export function gatewayProfiles(): GatewayProfileStore | undefined {
  if (isDesktopClient()) return desktopGatewayProfiles();
  return resolveBrowserGatewayConnection().source === 'configured'
    ? undefined
    : browserGatewayProfiles;
}
