import { gateway } from '../../gateway-client.js';
import { createSlotViewRecipeHostEntry } from '../recipe/recipe-quality-hosts.js';

import type { SlotView } from './slot-view.js';
import { refreshSlotViewDrafts } from './slot-view-edit-effects.js';
import { restoreSlotViewPanels } from './slot-view-panel-state.js';
import { refreshSlotViewRecipeRunnerOptions } from './slot-view-recipe-runner-effects.js';
import { clearSlotViewPR } from './slot-view-review-effects.js';
import { clearSlotViewSearch } from './slot-view-search-effects.js';
import { loadShownSlotViewTabs } from './slot-view-tab-content.js';
import { forgetSlotViewTabReads } from './slot-view-tab-reads.js';
import { enterSlotViewWorkbench } from './slot-view-url-effects.js';

/** Reset slot-local state before render when navigating to a different slot. */
export function prepareSlotViewSlotChange(view: SlotView): void {
  view._fileUrlReady = false;
  view._unpinnedWorkspaceRunId = null;
  view._resetRecipePanelState();
  view._reviewFullWidth = false;
  view._workbenchEntered = false;
  enterSlotViewWorkbench(view);
  forgetSlotViewTabReads(view);
  view._media = new Map();
  view._pinnedFolder = '';
  view._pinnedEntries = [];
  view._branchDiffBase = 'main';
  view._branchDiffFiles = [];
  view._branchDiffTestPatterns = null;
  view._branchDiffHead = '';
  view._branchDiffTotalAdd = 0;
  view._branchDiffTotalDel = 0;
  view._branchDiffLoading = false;
  view._branchDiffError = null;
  view._branchDiffBranches = [];
  view._branchDiffGeneration += 1;
  view._unavailableContextKeys = new Set();
  view._revealLine = 0;
  view._showInlineComments = false;
  clearSlotViewPR(view);
  clearSlotViewSearch(view);
  restoreSlotViewPanels(view);
  if (view._isLive) {
    if (gateway.connectionState === 'connected') {
      void view._beginLiveRecovery();
    } else {
      view._liveInitPending = true;
      void view._beginLiveRecovery();
    }
  } else {
    view._teardownLive();
  }
}

export function handleSlotViewWillUpdate(view: SlotView, changed: Map<string, unknown>): void {
  if (changed.has('_workbench') && view._media.size) {
    // A file comes back as it first looked, and an image that failed is tried again.
    const shown = new Set(view._workbench.shown.map((tab) => tab.ref));
    const media = [...view._media].filter(([path]) => shown.has(path));
    if (media.length < view._media.size) view._media = new Map(media);
  }
  if (!view._workbenchEntered && view._slot?.slot === view.slotId) {
    view._workbenchEntered = true;
    enterSlotViewWorkbench(view);
  }
  if (!changed.has('slotId') || !view.slotId || view.slotId === view._prevSlotId) return;
  prepareSlotViewSlotChange(view);
  view._prevSlotId = view.slotId;
}

function syncSlotViewLinkedRunWorkspace(view: SlotView, changed: Map<string, unknown>): void {
  if (!changed.has('_linkedRun')) return;
  if (view._linkedRun?.id && view._linkedRun.id !== view._unpinnedWorkspaceRunId) {
    view._unpinnedWorkspaceRunId = null;
  }
  if (
    (changed.get('_linkedRun') as { id?: string } | null)?.id !== view._linkedRun?.id &&
    view._isLive
  ) {
    view._workspaceReads.clear();
    void view._beginLiveRecovery();
  }
}

export function handleSlotViewUpdated(view: SlotView, changed: Map<string, unknown>): void {
  // Auto-focus new file input when prompt opens
  if (changed.has('_newFilePrompt') && view._newFilePrompt) {
    requestAnimationFrame(() => {
      const input = view.querySelector('.sv-new-file-input') as HTMLInputElement;
      input?.focus();
    });
  }
  if (changed.has('slotId') && view.slotId) {
    view._loadSlot();
    void view._refreshLinkedRun(view._linkedRun?.status ?? null);
  }
  // Another slot, or the slot's run changing, selects which drafts are current.
  if (changed.has('slotId') || changed.has('_slot')) {
    const previous = changed.get('_slot') as { currentRunId?: string | null } | null | undefined;
    if (changed.has('slotId') || previous?.currentRunId !== view._slot?.currentRunId) {
      view._saveConflicts = new Map();
      view._editNotice = '';
      void refreshSlotViewDrafts(view);
    }
  }
  syncSlotViewLinkedRunWorkspace(view, changed);
  if (changed.has('_workbench')) void loadShownSlotViewTabs(view);
  // Sync URL-backed local state
  if (
    (changed.has('_workbench') ||
      changed.has('_reviewPanelOpen') ||
      changed.has('_selectedRecipeRunId') ||
      changed.has('_selectedRecipeDependencyPath') ||
      changed.has('_selectedRecipeNodeId') ||
      changed.has('_selectedRecipeArtifactPath') ||
      changed.has('_recipeLightboxOpen') ||
      changed.has('_recipeLightboxMode') ||
      changed.has('_recipeLightboxPairIndex')) &&
    view._fileUrlReady
  ) {
    view._syncUrlState();
  }
  // Keep lightbox index aligned with selected artifact path so URL-restored
  // state (recipeViewer=1 + recipeArtifact=…) lands on the right item.
  if (
    view._recipeLightboxOpen &&
    (changed.has('_selectedRecipeArtifactPath') ||
      changed.has('_recipeLightboxOpen') ||
      changed.has('_linkedRun') ||
      changed.has('_selectedRecipeRunId'))
  ) {
    const recipeHost = createSlotViewRecipeHostEntry(
      view._linkedRun,
      view.slotId,
      view._selectedRecipeRun(),
    );
    if (recipeHost && view._selectedRecipeArtifactPath) {
      const items = view._recipeLightboxItems(recipeHost);
      const idx = items.findIndex((item) => item.path === view._selectedRecipeArtifactPath);
      if (idx >= 0 && idx !== view._recipeLightboxIndex) view._recipeLightboxIndex = idx;
    }
  }
  if (changed.has('_linkedRun') || changed.has('_slot')) {
    void refreshSlotViewRecipeRunnerOptions(view);
  }
  if (changed.has('_linkedRun') && view._fileUrlReady) view._syncUrlState();
}
