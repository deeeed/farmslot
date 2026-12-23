import type { ResourceStatusUpdatedPayload, SlotResource, SlotStatus } from '@farmslot/protocol';
import { Events } from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { subscribeResourceCache } from '../../resource-cache.js';
import { getState, subscribe } from '../../state.js';
import { readPreferredEditor } from '../../utils/ui-preferences-storage.js';
import { activeSlotPrepare, subscribeSlotPrepareTracker } from '../shared/slot-prepare-tracker.js';

import type { SlotView } from './slot-view.js';
import { refreshSlotViewDrafts } from './slot-view-edit-effects.js';
import { loadLayout } from './slot-view-layout.js';
import { restoreSlotViewPanelsForOwner } from './slot-view-panel-state.js';
import { refreshSlotViewRecipeRunnerOptions } from './slot-view-recipe-runner-effects.js';
import {
  connectSlotViewLayoutObserver,
  disconnectSlotViewLayoutObserver,
} from './slot-view-resize-effects.js';
import { restoreSlotViewActivityFromUrl } from './slot-view-url-effects.js';

/** One empty list, so a missing fleet does not re-render the view on every state change. */
const NO_SLOTS: readonly SlotStatus[] = [];

export function connectSlotView(view: SlotView): void {
  document.addEventListener('keydown', view._boundKeyHandler);
  window.addEventListener('hashchange', view._onHashChange);
  // Hydrate URL-pinned history modal state synchronously so any later
  // _syncUrlState call (run-refresh, recipe-runs refresh, etc.) sees the
  // correct internal state and doesn't need a URL fallback to survive.
  view._restoreHistoryFromUrl();
  const saved = readPreferredEditor();
  if (saved) view._editor = saved;

  restoreSlotViewLayout(view);
  restoreSlotViewActivityFromUrl(view);

  if (view.slotId) view._loadSlot();
  void refreshSlotViewRecipeRunnerOptions(view);

  const updateLinkedRun = () => {
    view._runQueries.sync();
  };

  // Drafts follow the fleet record: runs that are no longer current, and unreadable slots.
  let draftFleet: unknown;

  // Follow the same fleet projection as the rest of the application. subscribe() does not replay
  // the current state, so a view opened after fleet hydration starts from it.
  view._queueItems = getState().queueItems;
  view._fleetSlots = getState().fleet?.slots ?? NO_SLOTS;
  view._unsubState = subscribe((state) => {
    if (state.fleetObservation !== draftFleet) {
      draftFleet = state.fleetObservation;
      void refreshSlotViewDrafts(view);
    }
    if (view.slotId) {
      const slot = state.fleet?.slots.find((candidate) => candidate.slot === view.slotId) ?? null;
      if (!view._slot && slot) {
        view._loadSlot();
      } else if (view._slot !== slot) {
        const previousRunId = view._slot?.currentRunId ?? null;
        view._slot = slot;
        if ((slot?.currentRunId ?? null) !== previousRunId) updateLinkedRun();
      }
    }
    view._queueItems = state.queueItems;
    view._fleetSlots = state.fleet?.slots ?? NO_SLOTS;
    view._requestSlotSwitcherUpdate(view._fleetSlots);
  });

  // Init workspace when gateway connects (handles page refresh)
  view._unsubConn = gateway.onConnectionChange((conn) => {
    if (!view._isLive) return;
    if (conn === 'disconnected') {
      view._recoveryPhase = 'stale';
      view._recoveryMessage = 'Connection lost — waiting to recover from gateway';
      view._wsLoading = false;
      view._wsError = '';
      return;
    }
    if (conn === 'connected' && (view._liveInitPending || view._recoveryPhase !== 'live')) {
      view._liveInitPending = false;
      void view._beginLiveRecovery();
    }
    if (conn === 'connected') {
      void view._refreshWorkerHistoryCapability();
    }
  });

  updateLinkedRun();

  // Resource status updates (from polling)
  view._unsubResourceStatus = gateway.subscribe<ResourceStatusUpdatedPayload>(
    Events.RESOURCE_STATUS_UPDATED,
    (payload) => handleSlotViewResourceStatusUpdate(view, payload),
  );

  view._unsubPrepareTracker = subscribeSlotPrepareTracker(() => {
    view._activePrepare = view.slotId ? activeSlotPrepare(view.slotId) : null;
  });

  view._unsubPanelOwner = subscribeResourceCache(() => restoreSlotViewPanelsForOwner(view));

  connectSlotViewLayoutObserver(view);
}

export function disconnectSlotView(view: SlotView): void {
  document.removeEventListener('keydown', view._boundKeyHandler);
  window.removeEventListener('hashchange', view._onHashChange);
  view._unsubState?.();
  view._unsubConn?.();
  view._unsubResourceStatus?.();
  view._unsubPrepareTracker?.();
  view._unsubPanelOwner?.();
  disconnectSlotViewLayoutObserver(view);
  view._cancelResourceRestoreRetry();
  view._teardownLive();
  view._confirmTimer.clear();
  view._copyFeedback.clear();
}

function restoreSlotViewLayout(view: SlotView): void {
  const layout = loadLayout();
  if (layout.sidebarWidth) view._sidebarWidth = layout.sidebarWidth;
  if (layout.terminalHeight) view._terminalHeight = layout.terminalHeight;
  if (layout.terminalOpen !== undefined) view._terminalOpen = layout.terminalOpen;
  if (layout.sidebarOpen !== undefined) view._sidebarOpen = layout.sidebarOpen;
  if (layout.sections) view._sections = { ...view._sections, ...layout.sections };
  if (layout.activity) view._activity = layout.activity as typeof view._activity;
  if (layout.pinnedHeight) view._pinnedHeight = layout.pinnedHeight;
  if (layout.streamWidth) view._streamWidth = layout.streamWidth;
  if (layout.reviewPanelWidth) view._reviewPanelWidth = layout.reviewPanelWidth;
  if (layout.selectedAgentContextIds)
    view._selectedAgentContextIds = layout.selectedAgentContextIds;
  // M8: Legacy migration — apply the flat selectedAgentContextId only to
  // the current slot, then delete the legacy key so it doesn't bleed into
  // other slots opened subsequently.
  if (layout.selectedAgentContextId && view.slotId && !view._selectedAgentContextIds[view.slotId]) {
    view._selectedAgentContextIds = {
      ...view._selectedAgentContextIds,
      [view.slotId]: layout.selectedAgentContextId,
    };
    delete (layout as Record<string, unknown>).selectedAgentContextId;
    view._saveLayout();
  }
  view._selectedAgentContextId = view._selectedAgentContextIds[view.slotId] ?? 'primary';
}

function handleSlotViewResourceStatusUpdate(
  view: SlotView,
  payload: ResourceStatusUpdatedPayload,
): void {
  if (payload.slotId === view.slotId && view._resources.length > 0) {
    view._resources = view._resources.map((resource) => {
      const updated = payload.resources.find((candidate) => candidate.id === resource.id);
      return updated
        ? {
            ...resource,
            status: updated.status as SlotResource['status'],
            stream: updated.stream,
          }
        : resource;
    });
  }
}
