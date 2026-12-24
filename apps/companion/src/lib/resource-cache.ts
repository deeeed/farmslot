import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState } from 'react-native';

import { ResourceCacheOwner, resourceIdentityStorageKey } from '@farmslot/local-store';
import { createNativeSqliteResourceStore } from '@farmslot/local-store/native';
import {
  bundledConversationRuntime,
  createResourceCacheTransport,
  type GatewayResourceCache,
  networkCostHint,
  networkInformationEvents,
  readStoredResource,
  type ResourceConnectionInputs,
  type ResourceQuery,
  type ResourceStoreMetadata,
  resourceStoreScopeId,
} from '@farmslot/protocol/client-cache';

import { useConnectionStore } from '../store/connection';

import { artifactUrl, setHeldArtifactLookup } from './artifact-url';
import { startContentPrefetch } from './content-prefetch';
import { createEvidenceMediaHolder, type EvidenceMediaHolder } from './evidence-media';
import { nativeEvidenceMediaFiles } from './evidence-media-files';
import { gatewayResourceSource } from './gateway-http-auth';
import { fetchRunArtifactBytes } from './held-content';
import { sharedLifetime } from './shared-lifetime';
import type { WorkspaceAccess } from './workspace-access';

let notice: string | undefined;
let artifactNotice: string | undefined;
export function reportArtifactRefreshError(error: unknown | undefined): void {
  artifactNotice = error ? 'Could not refresh this artifact. Showing the saved copy.' : undefined;
  notify();
}

export function readStored<T>(
  query: ResourceQuery<T>,
  onStored?: (data: T) => unknown,
): Promise<T> {
  return readStoredResource(getResourceCache, query, onStored);
}
let prefetch:
  | { cache: GatewayResourceCache; farm: boolean; media?: EvidenceMediaHolder; stop: () => void }
  | undefined;
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};
const owner = new ResourceCacheOwner({
  contentBudgetBytes: 500 * 1024 * 1024,
  maxInactiveEntries: 25,
  runListRowView: 'summary',
  conversationRuntime: bundledConversationRuntime,
  identities(gatewayUrl, profileId) {
    const key = resourceIdentityStorageKey(gatewayUrl, profileId);
    return {
      load: () => AsyncStorage.getItem(key),
      save: async (identity) => {
        if (identity) await AsyncStorage.setItem(key, JSON.stringify(identity));
        else await AsyncStorage.removeItem(key);
      },
    };
  },
  openStore: (metadata) =>
    createNativeSqliteResourceStore({ scope: metadata.scope, deleteFiles: deleteScopeMedia }),
  onNotice(value) {
    notice = value;
    notify();
  },
  onError(error) {
    notice = `Offline storage could not close: ${error instanceof Error ? error.message : String(error)}`;
    notify();
  },
});
owner.subscribe(notify);
owner.subscribe(bindMedia);
owner.subscribe(bindPrefetch);

/**
 * Pending gates' videos and large images, kept as files by digest for the rendered offline store
 * scope and deleted with it (ADR-071). They download only on a LAN route: without a network-type
 * API in this binary, that is how the app knows it is on Wi-Fi.
 */
let media: { scope: string; holder: EvidenceMediaHolder } | undefined;

function scopeMedia(scopeId: string): EvidenceMediaHolder {
  return createEvidenceMediaHolder({
    files: nativeEvidenceMediaFiles(scopeId),
    source(entry) {
      const state = useConnectionStore.getState();
      return gatewayResourceSource(
        artifactUrl(
          state.gatewayUrl,
          entry.runId,
          entry.path,
          undefined,
          undefined,
          entry.bundleDigest,
        ),
        state.activeProfileHttpAuthHeaders,
      );
    },
    allowed() {
      const state = useConnectionStore.getState();
      return state.profiles.find((profile) => profile.id === state.activeProfileId)?.kind === 'lan';
    },
    log: (message) => console.info(message),
  });
}

/** One holder per rendered store scope; a profile switch keeps the previous scope's files. */
function bindMedia(): void {
  const scope = useConnectionStore.getState().signedOut ? undefined : owner.renderMetadata?.scope;
  const scopeId = scope ? resourceStoreScopeId(scope) : undefined;
  if (media?.scope === scopeId) return;
  media?.holder.dispose();
  media = scopeId ? { scope: scopeId, holder: scopeMedia(scopeId) } : undefined;
  setHeldArtifactLookup(media?.holder);
}

/**
 * A deleted offline store takes its scope's held evidence with it, however it was retired. The
 * store awaits this, so a failure fails the deletion and the owner deletes the scope again.
 */
async function deleteScopeMedia(scopeId: string): Promise<void> {
  const current = media?.scope === scopeId ? media.holder : undefined;
  if (current) {
    media = undefined;
    setHeldArtifactLookup(undefined);
  }
  try {
    if (current) await current.destroy();
    else {
      await nativeEvidenceMediaFiles(scopeId).clear();
      console.info('[evidence-media] cleared');
    }
  } catch (error) {
    console.warn('[evidence-media] delete failed', error);
    throw error;
  }
}

function connectionInputs(): ResourceConnectionInputs {
  const state = useConnectionStore.getState();
  const client = state.client;
  const connected =
    client?.connectionState === 'connected' && client.gatewayUrl === state.gatewayUrl;
  return {
    id: client?.connectionGeneration ?? 0,
    connected,
    foreground: AppState.currentState === 'active',
    metered: networkCostHint(),
    gatewayUrl: state.gatewayUrl,
    profileId: state.activeProfileId || undefined,
    authentication: connected ? client?.authenticatedConnection : undefined,
    reason: client?.resourceConnectionReason,
  };
}

interface SyncConnectionSnapshot {
  client: unknown;
  status: unknown;
  signedOut: unknown;
  gatewayUrl: unknown;
  activeProfileId: unknown;
  workspaceAccess: unknown;
  authorityEpoch: unknown;
  connectionState: unknown;
  connectionGeneration: unknown;
  authenticatedConnection: unknown;
  resourceConnectionReason: unknown;
}

let lastSyncSnapshot: SyncConnectionSnapshot | undefined;

function readSyncSnapshot(): SyncConnectionSnapshot {
  const state = useConnectionStore.getState();
  const client = state.client;
  return {
    client,
    status: state.status,
    signedOut: state.signedOut,
    gatewayUrl: state.gatewayUrl,
    activeProfileId: state.activeProfileId,
    workspaceAccess: state.workspaceAccess,
    authorityEpoch: state.authorityEpoch,
    connectionState: client?.connectionState,
    connectionGeneration: client?.connectionGeneration,
    authenticatedConnection: client?.authenticatedConnection,
    resourceConnectionReason: client?.resourceConnectionReason,
  };
}

function sameSyncSnapshot(
  a: SyncConnectionSnapshot | undefined,
  b: SyncConnectionSnapshot,
): boolean {
  return (
    a !== undefined &&
    a.client === b.client &&
    a.status === b.status &&
    a.signedOut === b.signedOut &&
    a.gatewayUrl === b.gatewayUrl &&
    a.activeProfileId === b.activeProfileId &&
    a.workspaceAccess === b.workspaceAccess &&
    a.authorityEpoch === b.authorityEpoch &&
    a.connectionState === b.connectionState &&
    a.connectionGeneration === b.connectionGeneration &&
    a.authenticatedConnection === b.authenticatedConnection &&
    a.resourceConnectionReason === b.resourceConnectionReason
  );
}

function sync(): void {
  const state = useConnectionStore.getState();
  lastSyncSnapshot = readSyncSnapshot();
  owner.update({
    client: state.client,
    signedOut: state.signedOut,
    connection: connectionInputs(),
  });
  bindMedia();
  // Authentication can change farm access without a new cache.
  bindPrefetch();
}

function onConnectionStoreChange(): void {
  const next = readSyncSnapshot();
  if (sameSyncSnapshot(lastSyncSnapshot, next)) return;
  sync();
}

/**
 * One content prefetcher per persistent cache; it stops when that cache is retired. Farm access
 * decides whether it can read the projects' default branches, so a change restarts it.
 */
function bindPrefetch(): void {
  const cache = owner.cache;
  const farm = getResourceWorkspaceAccess() === 'farm';
  const holder = media?.holder;
  if (
    prefetch
      ? prefetch.cache === cache && prefetch.farm === farm && prefetch.media === holder
      : !cache
  )
    return;
  prefetch?.stop();
  prefetch = undefined;
  const client = useConnectionStore.getState().client;
  if (!cache || !client) return;
  prefetch = {
    cache,
    farm,
    media: holder,
    stop: startContentPrefetch({
      cache,
      farm,
      media: holder,
      transport: createResourceCacheTransport(client, connectionInputs),
      request: (method, params, signal) => client.request(method, params, undefined, { signal }),
      readArtifact(artifact, signal) {
        const state = useConnectionStore.getState();
        return fetchRunArtifactBytes(
          state.gatewayUrl,
          state.activeProfileHttpAuthHeaders,
          artifact,
          signal,
        );
      },
    }),
  };
}

/** Each mounted app root holds the cache; it closes only after the last root releases it. */
export const initializeNativeResourceCache = sharedLifetime(() => {
  const stopStore = useConnectionStore.subscribe(onConnectionStoreChange);
  const appState = AppState.addEventListener('change', sync);
  const networkEvents = networkInformationEvents();
  networkEvents?.addEventListener('change', sync);
  sync();
  return () => {
    stopStore();
    appState.remove();
    networkEvents?.removeEventListener('change', sync);
    lastSyncSnapshot = undefined;
    void owner.dispose().catch((error: unknown) => {
      notice = `Offline storage could not close: ${error instanceof Error ? error.message : String(error)}`;
      notify();
    });
  };
});

export function getResourceCache(): GatewayResourceCache | undefined {
  return owner.cache;
}
export function getResourceWorkspaceAccess(): WorkspaceAccess {
  return owner.renderMetadata?.authority.workspaceAccess ?? 'none';
}
export function getResourceWorkspaceKey(): string | undefined {
  return owner.renderKey;
}
export function getResourceStoreMetadata(): ResourceStoreMetadata | undefined {
  return owner.renderMetadata;
}
export function getResourceStoreNotice(): string | undefined {
  return owner.cache ? (notice ?? artifactNotice) : undefined;
}
export function subscribeResourceCache(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Last verified owner for native query dependencies, also available during cold offline render. */
export function getResourceNativeOwnerId(): string | undefined {
  return owner.renderMetadata?.scope.principalId;
}
