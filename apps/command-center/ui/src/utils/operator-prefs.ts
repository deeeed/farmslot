import {
  applyOperatorPrefs,
  Events,
  isOperatorPrefs,
  Methods,
  type OperatorPrefChoiceKey,
  OperatorPrefsClient,
  type OperatorPrefsConnection,
  type OperatorUiPreferences,
  type PRTakeoverChange,
  resolveOperatorPrefs,
} from '@farmslot/protocol';

import { gateway } from '../gateway-client.js';
import {
  getResourceNativeOwnerId,
  getResourceWorkspaceKey,
  subscribeResourceCache,
} from '../resource-cache.js';

import { safeLsGet, safeLsSet } from './storage.js';
import { resolveDispatchPreferenceScope } from './ui-preferences-storage.js';

export type ComposerShortcut = OperatorUiPreferences['chat.composer.shortcut'];
export type ComposerDelivery = OperatorUiPreferences['chat.composer.delivery'];

const CACHE_KEY = 'farmslot:operator-prefs';
const CHANGED = 'farmslot:operator-prefs-changed';

/** Where this browser kept each preference before the gateway did. */
const LEGACY_KEYS: Readonly<Record<OperatorPrefChoiceKey, string>> = {
  'chat.composer.delivery': 'farmslot:chat-composer:delivery',
  'chat.composer.shortcut': 'farmslot:chat-composer:shortcut',
  'ui.showAccountProfiles': 'farmslot:show-account-profiles',
};

/** This browser's copy. `synced` is false while its choices were never sent to a gateway. */
interface LocalPrefs {
  synced: boolean;
  preferences: Partial<OperatorUiPreferences>;
}

/** Copies the browser refused to store; they last until this page closes. */
const unstored = new Map<string, LocalPrefs>();

/** One gateway and one exact signed-in identity, also known while offline. */
function cacheKey(): string {
  return `${CACHE_KEY}:${getResourceWorkspaceKey() ?? ''}`;
}

function parseJson(raw: string | null): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    // A damaged copy reads as missing; the next sync replaces it.
    return undefined;
  }
}

function readLegacy(): Partial<OperatorUiPreferences> {
  // Old keys name no generation, so a reissued principal id must not inherit them.
  if (gateway.authenticatedPrincipal?.generation) return {};
  const principalId = getResourceNativeOwnerId();
  const scope = resolveDispatchPreferenceScope(principalId, getResourceWorkspaceKey());
  const saved = Object.entries(LEGACY_KEYS).flatMap(([key, base]) => {
    // Account profiles always fell back to the browser-wide choice; the composer never did.
    const browserWide = key === 'ui.showAccountProfiles' || !principalId;
    const raw = (scope && safeLsGet(`${base}:${scope}`)) ?? (browserWide ? safeLsGet(base) : null);
    const value = key === 'ui.showAccountProfiles' ? parseJson(raw) : raw;
    return isOperatorPrefs({ [key]: value }) ? [[key, value]] : [];
  });
  const preferences: unknown = Object.fromEntries(saved);
  return isOperatorPrefs(preferences) ? preferences : {};
}

function readLocal(): LocalPrefs {
  const key = cacheKey();
  const held = unstored.get(key);
  if (held) return held;
  const saved = parseJson(safeLsGet(key));
  if (saved && typeof saved === 'object' && 'preferences' in saved && 'synced' in saved)
    if (isOperatorPrefs(saved.preferences))
      return { synced: saved.synced === true, preferences: saved.preferences };
  return { synced: false, preferences: readLegacy() };
}

function notifyChanged(): void {
  window.dispatchEvent(new CustomEvent(CHANGED));
}

function writeLocal(local: LocalPrefs): void {
  const key = cacheKey();
  if (safeLsSet(key, JSON.stringify(local))) unstored.delete(key);
  else unstored.set(key, local);
  notifyChanged();
}

/** The signed-in person's preferences, or this browser's copy while offline. */
export function readOperatorPrefs(): OperatorUiPreferences {
  return resolveOperatorPrefs(readLocal().preferences);
}

function connection(): OperatorPrefsConnection | undefined {
  const principal = gateway.authenticatedPrincipal;
  const owner = getResourceNativeOwnerId();
  if (!principal || (owner !== undefined && owner !== principal.id)) return undefined;
  if (gateway.authenticatedConnection?.capabilities.operatorPrefs !== 1) return undefined;
  return {
    key: `${gateway.resourceConnectionId}:${cacheKey()}`,
    principal,
    get: () => gateway.request(Methods.OPERATOR_PREFS_GET, {}),
    set: (params) => gateway.request(Methods.OPERATOR_PREFS_SET, params),
  };
}

export const operatorPrefs = new OperatorPrefsClient({
  connection,
  unsynced: () => {
    const local = readLocal();
    return local.synced ? {} : local.preferences;
  },
  current: readOperatorPrefs,
  store: (preferences) => writeLocal({ synced: true, preferences }),
  changed: notifyChanged,
});

export async function saveOperatorPrefs(changes: Partial<OperatorUiPreferences>): Promise<void> {
  const connected = gateway.connectionState === 'connected';
  if (connected && gateway.authenticatedConnection?.capabilities.operatorPrefs !== 1) {
    // An older gateway keeps no preferences: this browser holds the choice until one does.
    writeLocal({
      synced: false,
      preferences: applyOperatorPrefs(readLocal().preferences, changes),
    });
    return;
  }
  await operatorPrefs.save(changes);
}

/** Whether the signed-in gateway keeps the PRs a person took over. */
export function gatewayKeepsTakeovers(): boolean {
  return gateway.authenticatedConnection?.capabilities.prTakeovers === 1;
}

export function changeTakeovers(takeovers: PRTakeoverChange): Promise<void> {
  return operatorPrefs.change({ takeovers });
}

/** Why the last sync failed, while the browser's own copy is shown instead. */
export function operatorPrefsSyncError(): string {
  return operatorPrefs.syncError;
}

const sync = (): void => void operatorPrefs.sync();

let started = false;

function start(): void {
  if (started) return;
  started = true;
  subscribeResourceCache(sync);
  gateway.onConnectionChange(sync);
  gateway.subscribe(Events.OPERATOR_PREFS_UPDATED, (payload) => operatorPrefs.receive(payload));
}

/** Calls `listener` when a preference or the signed-in identity changes, in this tab or another. */
export function subscribeOperatorPrefs(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key.startsWith(CACHE_KEY)) listener();
  };
  start();
  sync();
  const stopIdentity = subscribeResourceCache(listener);
  window.addEventListener(CHANGED, listener);
  window.addEventListener('storage', onStorage);
  return () => {
    stopIdentity();
    window.removeEventListener(CHANGED, listener);
    window.removeEventListener('storage', onStorage);
  };
}
