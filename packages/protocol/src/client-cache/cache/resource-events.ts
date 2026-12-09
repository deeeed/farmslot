import type { ResourceChangedPayload } from '../../transport/events.js';
import type { EntityView } from '../entity-views.js';
import { isKnownResourceFamily, RESOURCE_REREAD_INTERVAL_MS, resourceKeyId } from '../keys.js';

import type { NativeConversationsController } from './conversations.js';
import type { EntityViewsController } from './entity-views.js';
import type { CacheNotifier } from './notifications.js';
import type { QueryFetchController } from './query-fetch.js';
import type { RunListController } from './run-list.js';
import { type CacheState, type QueryEntry, updateCollectors } from './types.js';

export function createResourceChangeHandler(
  state: CacheState,
  notifier: CacheNotifier,
  entityViews: EntityViewsController,
  runList: RunListController,
  conversations: NativeConversationsController,
  fetcher: QueryFetchController,
): (payload: ResourceChangedPayload) => void {
  function applyResourceChange(
    change: ResourceChangedPayload['changes'][number],
    entitySync: boolean,
    changedViews: Set<EntityView>,
    notifiedEntries: Set<QueryEntry>,
  ): void {
    const id = resourceKeyId(change.key);
    if (change.revision <= (state.revisions.get(id) ?? -1)) return;
    state.revisions.set(id, change.revision);
    if (entitySync) {
      for (const view of entityViews.entityViews()) {
        if (view.applyChange(change)) changedViews.add(view);
      }
    }
    // An entity view applied its own collection's change above. Any other dependency changes
    // what the gateway would serve without a push: the view is stale until it reads again.
    const affected = [...state.entries.values()].filter(
      (entry) =>
        entry.dependencyIds.has(id) &&
        !(entitySync && entityViews.entityViewFor(entry.query)?.collectionKeyId === id),
    );
    // Coverage counts declared dependencies only, so a known key that no entry declares (another
    // slot, an unopened workspace) changes nothing held. Only a family this client cannot name might.
    if (!affected.length && isKnownResourceFamily(change.key?.family)) return;
    const targets = affected.length ? affected : [...state.entries.values()];
    for (const entry of targets) {
      if (entitySync) entityViews.entityViewFor(entry.query)?.requireVersions();
      if (!affected.length) entry.unknownGeneration++;
      const floor =
        entry.query.rereadIntervalMs?.[change.key.family] ??
        RESOURCE_REREAD_INTERVAL_MS[change.key.family];
      entry.rereadFloor = Math.min(entry.rereadFloor ?? Infinity, (affected.length && floor) || 0);
      entry.dirty = true;
      if (entry.state.status !== 'stale') {
        entry.state = { ...entry.state, status: 'stale' };
        notifiedEntries.add(entry);
      }
      if (!entry.pending) fetcher.schedule(entry);
    }
  }

  return function changedResources(payload: ResourceChangedPayload): void {
    if (state.disposed || !state.usable) return;
    const epoch = state.connection.capabilities?.resourceChanges?.epoch;
    if (payload.version !== 1 || payload.epoch !== epoch) {
      state.usable = false;
      updateCollectors(state);
      state.version++;
      runList.abortRunList();
      entityViews.unverifyAll();
      for (const entry of state.entries.values()) notifier.invalidate(entry);
      state.options.transport.resynchronize();
      return;
    }
    conversations.resourcesChanged(payload);
    const entitySync = entityViews.entitySyncOn();
    const changedViews = new Set<EntityView>();
    const notifiedEntries = new Set<QueryEntry>();
    for (const change of payload.changes) {
      if (!Number.isSafeInteger(change.revision) || change.revision < 0) {
        state.usable = false;
        updateCollectors(state);
        for (const entry of state.entries.values()) notifier.invalidate(entry);
        state.options.transport.resynchronize();
        return;
      }
      applyResourceChange(change, entitySync, changedViews, notifiedEntries);
    }
    notifier.notifyBatch(notifiedEntries);
    for (const view of changedViews) entityViews.refreshEntityView(view);
  };
}
