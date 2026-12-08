import { gateway } from '../../gateway-client.js';
import { createSlotViewRecipeHostEntry } from '../recipe/recipe-quality-hosts.js';
import type { ResourcePanel } from '../resources/resource-panel.js';

import type { SlotView } from './slot-view.js';
import { refreshSlotViewDrafts } from './slot-view-edit-effects.js';
import { slotViewPendingReviewDecision, slotViewReviewDrawerKey } from './slot-view-model.js';
import { refreshSlotViewRecipeRunnerOptions } from './slot-view-recipe-runner-effects.js';
import { connectSlotViewLayoutObserver } from './slot-view-resize-effects.js';
import { restoreSlotViewActivityFromUrl } from './slot-view-url-effects.js';

function resetSlotViewMediaPreviewState(view: SlotView): void {
  view._mediaDimensions = undefined;
  view._mediaDuration = undefined;
  view._mediaLoadError = '';
  view._mediaRate = 1;
  view._previewMode = 'preview';
}

/** Reset slot-local state before render when navigating to a different slot. */
export function prepareSlotViewSlotChange(view: SlotView): void {
  view._fileUrlReady = false;
  view._unpinnedWorkspaceRunId = null;
  view._cancelResourceRestoreRetry();
  view._resetRecipePanelState();
  view._dismissedReviewDrawerKey = '';
  view._openFiles = [];
  view._activeFile = '';
  resetSlotViewMediaPreviewState(view);
  view._activeResourceId = '';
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
  view._selectedAgentContextId = view._selectedAgentContextIds[view.slotId] ?? 'primary';
  view._unavailableContextKeys = new Set();
  view._revealLine = 0;
  view._showInlineComments = false;
  view._resourcePanelOpen = !!view._requestedResourceFromUrl();
  restoreSlotViewActivityFromUrl(view);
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
  if (changed.has('_activeFile')) {
    resetSlotViewMediaPreviewState(view);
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
      view._saveConflict = undefined;
      view._editNotice = '';
      void refreshSlotViewDrafts(view);
    }
  }
  syncSlotViewLinkedRunWorkspace(view, changed);
  // Sync URL-backed local state
  if (
    (changed.has('_activity') ||
      changed.has('_sidebarOpen') ||
      changed.has('_activeFile') ||
      changed.has('_activeResourceId') ||
      changed.has('_resourcePanelOpen') ||
      changed.has('_selectedRecipeRunId') ||
      changed.has('_selectedRecipeDependencyPath') ||
      changed.has('_selectedRecipeNodeId') ||
      changed.has('_selectedRecipeArtifactPath') ||
      changed.has('_recipeLightboxOpen') ||
      changed.has('_recipeLightboxMode') ||
      changed.has('_recipeLightboxPairIndex') ||
      changed.has('_reviewDrawerMode')) &&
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
  const requestedResource = view._requestedResourceFromUrl();
  if (view._resourcePanelOpen && (view._activeResourceId || requestedResource)) {
    const targetResource = view._activeResourceId || requestedResource || '';
    if (targetResource && view._activeResourceId !== targetResource) {
      view._activeResourceId = targetResource;
    }
    const panel = view.querySelector('resource-panel') as ResourcePanel | null;
    if (!panel?.activeIds.includes(targetResource)) {
      view._ensureResourcePanelSelection(targetResource, 2);
    }
  }
  // Auto-open review panel when a review gate decision becomes pending
  if (changed.has('_slot') && view._slot) {
    connectSlotViewLayoutObserver(view);
  }
  if (changed.has('_linkedRun') || changed.has('_slot')) {
    void refreshSlotViewRecipeRunnerOptions(view);
  }
  if (changed.has('_linkedRun')) {
    const hasSlotRecipeHost = !!createSlotViewRecipeHostEntry(view._linkedRun, view.slotId);
    const readyDecision = view._readyGateDecision();
    const reviewDecision = slotViewPendingReviewDecision(view._linkedRun);
    const drawerKey = slotViewReviewDrawerKey({
      run: view._linkedRun,
      readyDecision,
      reviewDecision,
      hasRecipeHost: hasSlotRecipeHost,
    });
    if (drawerKey && drawerKey !== view._dismissedReviewDrawerKey && !view._reviewPanelOpen) {
      view._reviewPanelOpen = true;
      view._saveLayout();
    }
    if (!drawerKey) view._dismissedReviewDrawerKey = '';
    if (view._fileUrlReady) {
      view._syncUrlState();
    }
  }
}
