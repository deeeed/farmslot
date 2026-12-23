import type { RecipeRunArtifactGroup, Run } from '@farmslot/protocol';

import { createSlotViewRecipeHostEntry } from '../recipe/recipe-quality-hosts.js';
import { refreshRunMirror } from '../shared/run-mirror-refresh.js';

import type { SlotViewRecipePresenter } from './slot-view-recipe-presenter.js';
import {
  slotViewDesiredRecipeRunId,
  slotViewSelectedRecipeArtifactPath,
  slotViewSelectedRecipeDependencyPath,
} from './slot-view-recipe-view-model.js';
import { clearLinkedRecipeSelection } from './slot-view-url-state.js';

export function resetSlotViewRecipePanelState(view: SlotViewRecipePresenter): void {
  view._linkedRun = null;
  // Reset the run-identity tracker too so that cross-slot navigation does not
  // carry the previous slot's run id forward. Without this, the next slot's
  // first _applyLinkedRun computes runChanged=true against the unrelated prior
  // slot's run and wipes the new slot's persisted role/context pin even though
  // that slot's run never changed.
  view._lastLinkedRunId = null;
  view._lastLinkedRunActiveTaskFile = null;
  view._lastLinkedRunReviewProgress = null;
  resetSlotViewRecipeLoadTokens(view);
  view._recipeRuns = [];
  view._recipeRunsHydrated = false;
  view._selectedRecipeRunId = '';
  view._selectedRecipeDependencyPath = '';
  view._selectedRecipeDependencyJson = '';
  view._selectedRecipeDependencyLoading = false;
  view._selectedRecipeDependencyError = '';
  view._selectedRecipeNodeId = '';
  view._recipeEvidenceMode = 'all';
  view._selectedRecipeArtifactPath = null;
  view._selectedRecipeArtifactText = '';
  view._selectedRecipeArtifactLoading = false;
  view._selectedRecipeArtifactError = '';
  view._recipeRunsLoading = false;
  view._recipeRunsError = '';
  retireSlotViewRunCommands(view);
  view._selectedRecipeEvidenceManifest = [];
  view._recipeEvidenceCache = null;
}

export function retireSlotViewRunCommands(view: SlotViewRecipePresenter): void {
  view._recipeExecutionOpen = false;
  view._recipeExecutionLabel = '';
  view._recipeExecutionArtifactPath = '';
  view._recipeExecutionRecipeRunId = '';
  view._pendingRecipeRunSelectionId = '';
  view._recipeCommandFeedback = '';
  view._mirrorRequest = undefined;
  view._mirrorRefreshing = false;
  view._mirrorRefreshFeedback = '';
  view._tmuxRestoreRequest = undefined;
  view._tmuxRestoreRunning = false;
  view._tmuxRestoreFeedback = '';
  view._tmuxRestoreError = '';
  view._runCommandError = '';
}

export async function refreshSlotViewArtifactMirror(view: SlotViewRecipePresenter): Promise<void> {
  if (
    !view._linkedRun?.id ||
    view._mirrorRequest ||
    view._runActionsBlocked ||
    !view._recipeRunsCurrent
  )
    return;
  const request = Symbol('mirror-sync');
  view._mirrorRequest = request;
  view._mirrorRefreshing = true;
  view._mirrorRefreshFeedback = '';
  let current = () => view.isConnected;
  try {
    const run = view._requireCurrentRecipes();
    current = view._captureRunScope();
    const result = await refreshRunMirror(run.id);
    if (!current()) return;
    view._mirrorRefreshFeedback = result.ok
      ? result.copied
        ? `Synced ${result.copied}`
        : 'Up to date'
      : result.reason || 'Artifact sync failed';
    if (result.ok) view._artifactMirrorEpoch += 1;
  } catch (error) {
    if (current())
      view._mirrorRefreshFeedback = error instanceof Error ? error.message : String(error);
  } finally {
    if (view._mirrorRequest === request) {
      view._mirrorRequest = undefined;
      view._mirrorRefreshing = false;
    }
  }
}

export function clearSlotViewRecipeRuns(view: SlotViewRecipePresenter): void {
  view._recipeRuns = [];
  view._recipeRunsHydrated = false;
  view._selectedRecipeRunId = '';
  view._selectedRecipeArtifactPath = null;
  resetSlotViewRecipeLoadTokens(view);
  view._recipeEvidenceCache = null;
}

function resetSlotViewRecipeLoadTokens(view: SlotViewRecipePresenter): void {
  view._selectedRecipeDependencyLoadToken = Symbol('recipe-library-load');
  view._selectedRecipeEvidenceManifestLoadToken = Symbol('recipe-evidence-manifest-load');
  view._selectedRecipeArtifactPreviewLoadToken = Symbol('recipe-artifact-preview-load');
}

export function applySlotViewRecipeRunsResult(
  view: SlotViewRecipePresenter,
  run: Run,
  result: { recipeRuns: RecipeRunArtifactGroup[]; selectedRecipeRunId: string | null },
): void {
  if (!view._recipeRunsHydrated && !view._selectedRecipeNodeId) {
    // Loading the run cleared the node a link named.
    view._selectedRecipeNodeId = view._requestedRecipeNodeFromUrl() ?? '';
    view._recipeEvidenceMode = view._selectedRecipeNodeId
      ? (view._requestedRecipeEvidenceModeFromUrl() ?? 'node')
      : 'all';
  }
  view._recipeRuns = result.recipeRuns;
  const pendingRecipeRunId = view._pendingRecipeRunSelectionId;
  const requestedRecipeRunId = view._requestedRecipeRunFromUrl();
  if (
    requestedRecipeRunId &&
    !view._recipeRunsHydrated &&
    !view._recipeRunsCurrent &&
    !result.recipeRuns.some((group) => group.id === requestedRecipeRunId)
  ) {
    // A saved list older than the linked run: leave the link's selection for the current list.
    view._selectedRecipeRunId = requestedRecipeRunId;
    view._selectedRecipeArtifactPath = view._requestedRecipeArtifactFromUrl();
    return;
  }
  const desiredId = slotViewDesiredRecipeRunId({
    recipeRuns: result.recipeRuns,
    requestedRecipeRunId,
    pendingRecipeRunId,
    currentRecipeRunId: view._selectedRecipeRunId,
    gatewaySelectedRecipeRunId: result.selectedRecipeRunId,
  });
  view._selectedRecipeRunId = desiredId;
  if (pendingRecipeRunId && desiredId === pendingRecipeRunId) {
    view._pendingRecipeRunSelectionId = '';
  }
  const selectedRun = result.recipeRuns.find((group) => group.id === desiredId) ?? null;
  const requestedRecipeArtifactPath = view._requestedRecipeArtifactFromUrl();
  const desiredRecipeArtifactPath = requestedRecipeArtifactPath ?? view._selectedRecipeArtifactPath;
  view._recipeEvidenceCache = null;
  const nextHost = createSlotViewRecipeHostEntry(run, view.slotId, selectedRun);
  view._selectedRecipeDependencyPath = slotViewSelectedRecipeDependencyPath({
    selectedRun,
    requestedDependency:
      view._requestedRecipeDependencyFromUrl() ??
      // A closed drawer's selection is not in the address.
      (view._reviewPanelOpen ? null : view._selectedRecipeDependencyPath),
  });
  view._selectedRecipeArtifactPath = slotViewSelectedRecipeArtifactPath({
    desiredRecipeArtifactPath,
    selectedRun,
    recipeHost: nextHost,
  });
  void view._loadSelectedRecipeDependency(nextHost);
  void view._loadSelectedRecipeEvidenceManifest(nextHost);
  void view._loadSelectedRecipeArtifactPreview(nextHost);
}

type RecipeHost = ReturnType<typeof createSlotViewRecipeHostEntry>;

/** The operator picked an included recipe, or the main one with an empty path. */
export function pickSlotViewRecipeDependency(
  view: SlotViewRecipePresenter,
  recipeHost: RecipeHost,
  path: string,
): void {
  clearLinkedRecipeSelection(view.slotId, 'recipe');
  view._selectedRecipeDependencyPath = path;
  view._selectedRecipeNodeId = '';
  view._selectedRecipeArtifactPath = null;
  view._recipeEvidenceCache = null;
  view._syncUrlState();
  void view._loadSelectedRecipeDependency(recipeHost);
  void view._loadSelectedRecipeArtifactPreview(recipeHost);
}

/** The operator picked a recipe step, or cleared the picked one. */
export function pickSlotViewRecipeNode(
  view: SlotViewRecipePresenter,
  recipeHost: RecipeHost,
  nodeId: string | null | undefined,
): void {
  clearLinkedRecipeSelection(view.slotId, 'node');
  view._selectedRecipeNodeId = nodeId ?? '';
  view._recipeEvidenceMode = view._selectedRecipeNodeId ? 'node' : 'all';
  view._selectedRecipeArtifactPath = null;
  view._recipeEvidenceCache = null;
  view._syncUrlState();
  void view._loadSelectedRecipeArtifactPreview(recipeHost);
}

/** The operator chose evidence for the picked step, or for the whole run. */
export function pickSlotViewRecipeEvidenceMode(
  view: SlotViewRecipePresenter,
  recipeHost: RecipeHost,
  mode: 'all' | 'node',
): void {
  clearLinkedRecipeSelection(view.slotId, 'artifact');
  view._recipeEvidenceMode = mode;
  view._selectedRecipeArtifactPath = null;
  view._recipeEvidenceCache = null;
  view._syncUrlState();
  void view._loadSelectedRecipeArtifactPreview(recipeHost);
}

/** The operator clicked an artifact: show it, or stop showing it. */
export function toggleSlotViewRecipeArtifact(view: SlotViewRecipePresenter, path: string): void {
  clearLinkedRecipeSelection(view.slotId, 'artifact');
  view._selectedRecipeArtifactPath = view._selectedRecipeArtifactPath === path ? null : path;
  view._syncUrlState();
}
