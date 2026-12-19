import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSyncExternalStore } from 'react';

import {
  Events,
  Methods,
  OperatorPrefsClient,
  type OperatorUiPreferences,
  resolveOperatorPrefs,
} from '@farmslot/protocol';

import { useConnectionStore } from '../store/connection';

import type { GatewayClient } from './gateway-client';
import {
  getResourceNativeOwnerId,
  getResourceWorkspaceKey,
  subscribeResourceCache,
} from './resource-cache';

const CACHE_KEY = '@farmslot:operatorPrefs';

/** The preferences on screen and the gateway identity they belong to. */
let shown: { owner: string; preferences: OperatorUiPreferences } | undefined;
let revision = 0;
let restoring = '';
const listeners = new Set<() => void>();

function changed(): void {
  revision += 1;
  for (const listener of listeners) listener();
}

/** One gateway and one exact signed-in identity, also known while offline. */
function ownerKey(): string {
  return getResourceWorkspaceKey() ?? '';
}

export function readOperatorPrefs(): OperatorUiPreferences {
  return shown?.owner === ownerKey() ? shown.preferences : resolveOperatorPrefs(undefined);
}

export const operatorPrefs = new OperatorPrefsClient({
  connection: () => {
    const client = useConnectionStore.getState().client;
    const principal = client?.authenticatedPrincipal;
    const owner = getResourceNativeOwnerId();
    // The principal outlives a pause in the background; a read then would fail and not be retried.
    if (client?.connectionState !== 'connected' || !principal) return undefined;
    if (owner !== undefined && owner !== principal.id) return undefined;
    if (client.authenticatedConnection?.capabilities.operatorPrefs !== 1) return undefined;
    return {
      key: `${client.connectionGeneration}:${ownerKey()}`,
      principal,
      get: () => client.request(Methods.OPERATOR_PREFS_GET, {}),
      set: (params) => client.request(Methods.OPERATOR_PREFS_SET, params),
    };
  },
  // Companion never kept these choices itself, so it has none to hand over.
  unsynced: () => ({}),
  current: readOperatorPrefs,
  store: (preferences) => {
    const owner = ownerKey();
    shown = { owner, preferences };
    changed();
    // Only the offline copy is lost when this fails; the gateway holds the record.
    AsyncStorage.setItem(`${CACHE_KEY}:${owner}`, JSON.stringify(preferences)).catch(
      (cause: unknown) => console.warn('[operator-prefs] offline copy not saved:', cause),
    );
  },
  changed,
});

/** Shows the last synced copy until the gateway answers, or for as long as it stays offline. */
async function restoreOfflineCopy(): Promise<void> {
  const owner = ownerKey();
  if (!owner || restoring === owner || shown?.owner === owner) return;
  restoring = owner;
  let saved: unknown;
  try {
    saved = JSON.parse((await AsyncStorage.getItem(`${CACHE_KEY}:${owner}`)) ?? 'null');
  } catch {
    // An unreadable copy counts as none; the next sync replaces it.
    return;
  }
  if (!saved || shown?.owner === owner || ownerKey() !== owner) return;
  shown = { owner, preferences: resolveOperatorPrefs(saved) };
  changed();
}

function refresh(): void {
  void restoreOfflineCopy();
  followClient();
  changed();
}

let subscribed: { client: GatewayClient; stop: () => void } | undefined;

/** A profile switch replaces the client, so its events are followed on the new one. */
function followClient(): void {
  const client = useConnectionStore.getState().client;
  if (client && client !== subscribed?.client) {
    subscribed?.stop();
    const stop = client.subscribe(Events.OPERATOR_PREFS_UPDATED, (payload: unknown) =>
      operatorPrefs.receive(payload),
    );
    subscribed = { client, stop };
  }
  void operatorPrefs.sync();
}

let started = false;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!started) {
    started = true;
    subscribeResourceCache(refresh);
    useConnectionStore.subscribe(followClient);
  }
  void restoreOfflineCopy();
  followClient();
  return () => {
    listeners.delete(listener);
  };
}

/** Re-renders on every preference, identity or sync change. */
export function useOperatorPrefs(): OperatorUiPreferences {
  useSyncExternalStore(
    subscribe,
    () => revision,
    () => revision,
  );
  return readOperatorPrefs();
}
