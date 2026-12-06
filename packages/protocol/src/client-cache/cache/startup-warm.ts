import { isEntityStoreId } from '../entity-views.js';
import { RUN_LIST_COLLECTION_ID } from '../run-list-versions.js';
import {
  readStoredQueryBatch,
  type ResourceStore,
  type StoredResourceQuery,
  type StoredResourceRows,
} from '../store.js';

import type { ResidentContentCache } from './resident-content.js';
import { type CacheState, STARTUP_QUERY_BYTES } from './types.js';

function populateStartupQueries(state: CacheState, batch: StoredResourceQuery[]): void {
  state.startupQueries.clear();
  let remaining = STARTUP_QUERY_BYTES;
  for (const saved of batch) {
    if (saved.bytes > remaining) continue;
    remaining -= saved.bytes;
    if (saved.id !== RUN_LIST_COLLECTION_ID && !isEntityStoreId(saved.id)) {
      state.startupQueries.set(saved.id, saved);
    }
  }
}

async function warmResidentArtifacts(
  resident: ResidentContentCache,
  readingStore: ResourceStore,
  current: () => boolean,
): Promise<boolean> {
  // Restore small aliased report bodies before exposing their cached run. Network
  // prefetch can be queued behind other gates, even when these bytes are already held.
  let contentRemaining = resident.limit;
  const content = (await readingStore.listContent())
    .filter((entry) => entry.kind === 'artifact' && entry.aliases?.length)
    .sort((a, b) => b.accessedAt - a.accessedAt);
  if (!current()) return false;
  for (const info of content) {
    const aliasCount = info.aliases?.length ?? 0;
    if (info.bytes * aliasCount > contentRemaining) continue;
    const saved = await readingStore.getContent(info);
    if (!current()) return false;
    if (!saved || saved.data.byteLength * aliasCount > contentRemaining) continue;
    contentRemaining -= saved.data.byteLength * aliasCount;
    for (const name of info.aliases ?? []) resident.remember(name, saved, saved.data);
  }
  return true;
}

export async function warmStoredQueries(
  state: CacheState,
  resident: ResidentContentCache,
  hydrateRunList: (rows: StoredResourceRows) => void,
  recoverStore: (error: unknown, failed: ResourceStore) => Promise<void>,
): Promise<void> {
  if (
    !state.store.persistent ||
    (state.startupStore === state.store &&
      state.startupOwnerVersion === state.hydrationOwnerVersion)
  ) {
    return;
  }
  const readingStore = state.store;
  const incarnation = state.storeVersion;
  const ownerVersion = state.hydrationOwnerVersion;
  const current = () =>
    !state.disposed &&
    state.store === readingStore &&
    !readingStore.deleted &&
    incarnation === state.storeVersion &&
    ownerVersion === state.hydrationOwnerVersion;
  try {
    const batch = await readStoredQueryBatch(readingStore, STARTUP_QUERY_BYTES);
    if (!current()) return;
    const collection = batch.find((saved) => saved.id === RUN_LIST_COLLECTION_ID);
    const rows =
      collection && readingStore.getRows
        ? await readingStore.getRows(RUN_LIST_COLLECTION_ID)
        : undefined;
    if (!current()) return;
    populateStartupQueries(state, batch);
    if (!(await warmResidentArtifacts(resident, readingStore, current))) return;
    if (rows) hydrateRunList(rows);
    state.startupStore = readingStore;
    state.startupOwnerVersion = ownerVersion;
  } catch (error) {
    await recoverStore(error, readingStore);
  }
}
