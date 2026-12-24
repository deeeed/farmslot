import {
  namesRecipeEvidence,
  normalizeViewAliasRoute,
} from '@farmslot/protocol/surfaces/view-links';

import { buildHash, hashParams, hashRoute, navigateHash } from '../../utils/url-state.js';

import type { SlotView } from './slot-view.js';
import {
  isSlotViewContextPinUnresolved,
  slotViewWorkspaceReadRunId,
} from './slot-view-linked-run-model.js';
import { loadShownSlotViewTabs } from './slot-view-tab-content.js';
import {
  getSlotViewHashParam,
  isSlotViewHashForSlot,
  requestedRunFromHash,
  slotViewHash,
} from './slot-view-url-state.js';

/** Read when the operator arrives, so a run that starts meanwhile never swaps the tabs. */
export function enterSlotViewWorkbench(
  view: Pick<SlotView, 'slotId' | '_slot' | '_workbenchRunId'>,
): void {
  const requested = requestedRunFromHash();
  const current = view._slot?.slot === view.slotId ? view._slot.currentRunId : undefined;
  view._workbenchRunId = requested && current && requested !== current ? requested : '';
}

export type SlotViewHashChangeTarget =
  | SlotView
  | (Pick<
      SlotView,
      | 'slotId'
      | '_slot'
      | '_workbench'
      | '_workbenchRunId'
      | 'isConnected'
      | '_historyOpen'
      | '_historyRunId'
    > & { _fileUrlReady: false });

export function handleSlotViewHashChange(view: SlotViewHashChangeTarget): void {
  if (!isSlotViewHashForSlot(view.slotId)) return;
  // Hydrate URL-pinned history and the workbench even while initial file hydration is pending
  // so Back/Forward navigation is never overwritten when file hydration finishes.
  restoreSlotViewHistoryFromUrl(view);
  enterSlotViewWorkbench(view);
  view._workbench.applyAddress();
  if (view._fileUrlReady) {
    const requestedRunId = requestedRunFromHash();
    const rePinningUnpinnedRun = Boolean(
      requestedRunId && requestedRunId === view._unpinnedWorkspaceRunId,
    );
    if (requestedRunId) {
      view._unpinnedWorkspaceRunId = null;
    }
    if (
      (requestedRunId && requestedRunId !== view._linkedRun?.id) ||
      isSlotViewContextPinUnresolved({
        run: view._linkedRun,
        requestedRunId,
        requestedContextId: getSlotViewHashParam('contextId'),
        slotId: view.slotId,
      })
    ) {
      // File restoration can synchronously sync the URL. Retire the old run
      // first so it cannot replace the newly requested task with its own ID.
      view._linkedRun = null;
    }
    void restoreSlotViewTabs(view);
    void view._refreshLinkedRun(view._linkedRun?.status ?? null);
    if (rePinningUnpinnedRun && view._isLive && view._linkedRun?.id === requestedRunId) {
      view._workspaceReads.clear();
      void view._beginLiveRecovery();
    }
  }
}

/** Read ?history=1&historyRun=<id> from the current hash and apply. */
export function restoreSlotViewHistoryFromUrl(
  view: Pick<SlotView, '_historyOpen' | '_historyRunId'>,
): void {
  const wantOpen = getSlotViewHashParam('history') === '1';
  const wantRun = getSlotViewHashParam('historyRun') ?? '';
  if (view._historyOpen !== wantOpen) view._historyOpen = wantOpen;
  if (view._historyRunId !== wantRun) view._historyRunId = wantRun;
}

export type SlotViewUrlSyncTarget = Pick<SlotView, 'slotId' | 'isConnected'> &
  Partial<
    Pick<
      SlotView,
      | '_workbench'
      | '_linkedRun'
      | '_linkedRunCurrent'
      | '_unpinnedWorkspaceRunId'
      | '_historyOpen'
      | '_historyRunId'
    >
  >;

/**
 * An old link to recipe evidence that names no run means the slot's own run. Opens it in Run Detail
 * once that run is known. True while the address still names the evidence, which must not be dropped.
 */
function followsRecipeLink(view: SlotViewUrlSyncTarget): boolean {
  const params = hashParams();
  if (!namesRecipeEvidence(params) && params.get('reviewDrawer') !== 'recipe') return false;
  if (!view._linkedRunCurrent) return true;
  if (!view._linkedRun) return false;
  params.set('runId', view._linkedRun.id);
  navigateHash(normalizeViewAliasRoute(buildHash(hashRoute(), params)), 'replace-route');
  return true;
}

/** Update URL hash with current local slot-view state (replaceState to avoid history spam) */
export function syncSlotViewUrlState(
  view: SlotViewUrlSyncTarget,
  contextId?: string,
  options?: { clearRunPin?: boolean },
): void {
  // Late file/run reads from a departing slot must not overwrite the next view.
  if (!view.isConnected || !isSlotViewHashForSlot(view.slotId)) return;
  // Until the workbench has read the address, writing it would drop what it names.
  if (view._workbench && !view._workbench.ready) return;
  if (followsRecipeLink(view)) return;
  const runForUrl = options?.clearRunPin
    ? undefined
    : (slotViewWorkspaceReadRunId(view) ?? requestedRunFromHash() ?? undefined);
  const contextForUrl = options?.clearRunPin
    ? undefined
    : (contextId ?? getSlotViewHashParam('contextId') ?? undefined);
  // Internal state is the single source of truth. Earlier sync calls from
  // _refreshLinkedRun happen before connectedCallback restores history state, so connectedCallback hydrates _historyOpen /
  // _historyRunId before the first sync and URL fallback is unnecessary here.
  const newHash = slotViewHash({
    slotId: view.slotId,
    runId: runForUrl,
    contextId: contextForUrl,
    shown: view._workbench?.shown,
    workbench: view._workbench?.addressPosition,
    historyOpen: view._historyOpen,
    historyRun: view._historyRunId,
  });
  if (location.hash !== newHash) {
    navigateHash(newHash, 'replace');
  }
}

/** Remove URL run/context pins while preserving all other slot-view hash parameters. */
export function clearSlotViewPinnedRunUrl(view: SlotViewUrlSyncTarget): void {
  syncSlotViewUrlState(view, undefined, { clearRunPin: true });
}

/** Reads the tabs on screen, and from then on keeps the address current. */
export async function restoreSlotViewTabs(view: SlotView): Promise<void> {
  await loadShownSlotViewTabs(view);
  view._fileUrlReady = true;
  syncSlotViewUrlState(view);
}
