import { navigateHash } from '../../utils/url-state.js';

import type { SlotView } from './slot-view.js';
import {
  isSlotViewContextPinUnresolved,
  slotViewWorkspaceReadRunId,
} from './slot-view-linked-run-model.js';
import { syncSlotViewDrawerWithUrl } from './slot-view-panel-state.js';
import { loadShownSlotViewTabs } from './slot-view-tab-content.js';
import {
  getSlotViewHashParam,
  isSlotViewHashForSlot,
  requestedRecipeArtifactFromHash,
  requestedRecipeDependencyFromHash,
  requestedRecipeEvidenceModeFromHash,
  requestedRecipeNodeFromHash,
  requestedRecipeRunFromHash,
  requestedRecipeViewerModeFromHash,
  requestedRunFromHash,
  slotViewHash,
  type SlotViewUrlState,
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
    // Now, not after the files are read: the workbench writes the address with its next update, and
    // the drawer's former state must not return to it.
    restoreSlotViewDrawerFromUrl(view);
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
      | '_unpinnedWorkspaceRunId'
      | '_reviewPanelOpen'
      | '_urlOpenedPanels'
      | '_recipeRunsHydrated'
      | '_selectedRecipeRunId'
      | '_selectedRecipeDependencyPath'
      | '_selectedRecipeNodeId'
      | '_recipeEvidenceMode'
      | '_selectedRecipeArtifactPath'
      | '_recipeLightboxOpen'
      | '_recipeLightboxMode'
      | '_recipeLightboxPairIndex'
      | '_historyOpen'
      | '_historyRunId'
    >
  >;

function recipeDrawerUrlState(view: SlotViewUrlSyncTarget): Partial<SlotViewUrlState> {
  // A link's recipe is selected once that run's recipes load; until then the address holds it.
  const linked = <T>(read: () => T | null): T | undefined =>
    view._recipeRunsHydrated ? undefined : (read() ?? undefined);
  return {
    recipeRun: view._selectedRecipeRunId || linked(requestedRecipeRunFromHash),
    recipeDependency:
      view._selectedRecipeDependencyPath || linked(requestedRecipeDependencyFromHash),
    recipeNode: view._selectedRecipeNodeId || linked(requestedRecipeNodeFromHash),
    recipeEvidenceMode: view._selectedRecipeNodeId
      ? view._recipeEvidenceMode
      : linked(requestedRecipeEvidenceModeFromHash),
    recipeArtifact: view._selectedRecipeArtifactPath || linked(requestedRecipeArtifactFromHash),
    recipeViewerOpen: view._recipeLightboxOpen,
    recipeViewerMode: view._recipeLightboxMode,
    recipeViewerPair: view._recipeLightboxPairIndex,
    reviewDrawerVisit: view._urlOpenedPanels?.has('review'),
  };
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
  const runForUrl = options?.clearRunPin
    ? undefined
    : (slotViewWorkspaceReadRunId(view) ?? requestedRunFromHash() ?? undefined);
  const contextForUrl = options?.clearRunPin
    ? undefined
    : (contextId ?? getSlotViewHashParam('contextId') ?? undefined);
  // Internal state is the single source of truth. Earlier sync calls from
  // _refreshLinkedRun/_refreshRecipeRuns happen before connectedCallback
  // restores history state, so connectedCallback hydrates _historyOpen /
  // _historyRunId before the first sync and URL fallback is unnecessary here.
  const newHash = slotViewHash({
    slotId: view.slotId,
    runId: runForUrl,
    contextId: contextForUrl,
    shown: view._workbench?.shown,
    workbench: view._workbench?.addressPosition,
    // A closed drawer leaves the address, or a reload would open it again.
    ...(view._reviewPanelOpen ? recipeDrawerUrlState(view) : {}),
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
  restoreSlotViewDrawerFromUrl(view);
  view._fileUrlReady = true;
  syncSlotViewUrlState(view);
}

export function restoreSlotViewDrawerFromUrl(view: SlotView): void {
  syncSlotViewDrawerWithUrl(view);
  view._recipeLightboxOpen = getSlotViewHashParam('recipeViewer') === '1';
  // A closed drawer keeps its selection for the next time the operator opens it.
  if (view._reviewPanelOpen) restoreSlotViewRecipeFromUrl(view);
}

function restoreSlotViewRecipeFromUrl(view: SlotView): void {
  view._selectedRecipeRunId = requestedRecipeRunFromHash() ?? view._selectedRecipeRunId;
  view._selectedRecipeDependencyPath = requestedRecipeDependencyFromHash() ?? '';
  view._selectedRecipeNodeId = requestedRecipeNodeFromHash() ?? '';
  view._selectedRecipeArtifactPath = requestedRecipeArtifactFromHash();
  view._recipeEvidenceMode = view._selectedRecipeNodeId
    ? (requestedRecipeEvidenceModeFromHash() ?? 'node')
    : 'all';
  view._recipeLightboxMode = requestedRecipeViewerModeFromHash();
  const pairIdx = Number(getSlotViewHashParam('recipeViewerPair') ?? '');
  view._recipeLightboxPairIndex = Number.isFinite(pairIdx) && pairIdx > 0 ? pairIdx : 0;
  view._recipeEvidenceCache = null;
}
