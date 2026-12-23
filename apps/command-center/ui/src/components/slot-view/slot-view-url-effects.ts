import type { GitDiffResult } from '@farmslot/protocol';
import { Methods } from '@farmslot/protocol';

import { isExpectedReadAbsence } from '../../utils/resource-read-status.js';
import { buildHash, navigateHash, parseHashRoute } from '../../utils/url-state.js';
import { browserViewState } from '../../utils/view-state.js';
import type { ResourcePanel } from '../resources/resource-panel.js';
import {
  WorkspaceReadCancelledError,
  WorkspaceReadUnavailableError,
} from '../workspace/workspace-reads.js';

import type { SlotView } from './slot-view.js';
import { committedReviewFileDiffRequest } from './slot-view-branch-model.js';
import {
  isSlotViewContextPinUnresolved,
  slotViewWorkspaceReadRunId,
} from './slot-view-linked-run-model.js';
import { loadSlotViewGitFileContent } from './slot-view-live-effects.js';
import {
  branchDiffKey,
  parseBranchDiffKey,
  slotViewPendingReviewSnapshot,
} from './slot-view-model.js';
import { syncSlotViewPanelsWithUrl } from './slot-view-panel-state.js';
import {
  getSlotViewHashParam,
  isSlotViewHashForSlot,
  requestedFileFromHash,
  requestedRecipeArtifactFromHash,
  requestedRecipeDependencyFromHash,
  requestedRecipeEvidenceModeFromHash,
  requestedRecipeNodeFromHash,
  requestedRecipeRunFromHash,
  requestedRecipeViewerModeFromHash,
  requestedResourceFromHash,
  requestedReviewDrawerModeFromHash,
  requestedRunFromHash,
  slotSessionField,
  slotViewHash,
  type SlotViewUrlState,
} from './slot-view-url-state.js';

export type SlotViewHashChangeTarget =
  | SlotView
  | (Pick<
      SlotView,
      'slotId' | 'isConnected' | '_activity' | '_sidebarOpen' | '_historyOpen' | '_historyRunId'
    > & { _fileUrlReady: false });

export function handleSlotViewHashChange(view: SlotViewHashChangeTarget): void {
  if (!isSlotViewHashForSlot(view.slotId)) return;
  // Hydrate URL-pinned history and sidebar activity even while initial file hydration is pending
  // so Back/Forward navigation to/from ?tab=diff is never overwritten when file hydration finishes.
  restoreSlotViewHistoryFromUrl(view);
  restoreSlotViewActivityFromUrl(view);
  // When navigating to the same slot with a different ?file= param, _initLive
  // won't re-run (slotId didn't change), so we must restore the file here.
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
    void restoreSlotViewFileFromUrl(view);
    restoreSlotViewResourceFromUrl(view);
    void view._refreshLinkedRun(view._linkedRun?.status ?? null);
    if (rePinningUnpinnedRun && view._isLive && view._linkedRun?.id === requestedRunId) {
      view._workspaceReads.clear();
      void view._beginLiveRecovery();
    }
  }
}

export type SlotViewActivityTarget = Pick<SlotView, '_activity' | '_sidebarOpen'> & {
  _getHashParam?: (name: string) => string | null;
};

const urlActivityOverrides = new WeakMap<
  SlotViewActivityTarget,
  { activity: SlotView['_activity']; sidebarOpen: boolean }
>();

/** Clear any recorded URL activity override when the operator manually changes sidebar activity. */
export function clearSlotViewActivityUrlOverride(view: SlotViewActivityTarget): void {
  urlActivityOverrides.delete(view);
}

/**
 * Read ?tab=diff or ?activity=info from the current hash and open the matching sidebar activity.
 * Leaves branch-diff loading to `initSlotViewLive` so PR base detection runs first, preserves saved
 * sidebar activity (such as `source`) on bare `#slot/<id>` reloads, and restores the pre-override
 * activity when navigating Back or switching away from `?tab=diff` / `?activity=info`.
 */
export function restoreSlotViewActivityFromUrl(view: SlotViewActivityTarget): void {
  const readParam = (name: string): string | null =>
    typeof view._getHashParam === 'function'
      ? view._getHashParam(name)
      : getSlotViewHashParam(name);
  const tab = readParam('tab');
  const activity = readParam('activity');
  if (tab === 'diff' || activity === 'changes') {
    if (!urlActivityOverrides.has(view)) {
      urlActivityOverrides.set(view, {
        activity: view._activity === 'changes' ? 'explorer' : view._activity,
        sidebarOpen: view._sidebarOpen,
      });
    }
    view._activity = 'changes';
    view._sidebarOpen = true;
    return;
  }
  if (activity === 'info') {
    if (!urlActivityOverrides.has(view)) {
      urlActivityOverrides.set(view, {
        activity: view._activity === 'info' ? 'explorer' : view._activity,
        sidebarOpen: view._sidebarOpen,
      });
    }
    view._activity = 'info';
    view._sidebarOpen = true;
    return;
  }
  const previous = urlActivityOverrides.get(view);
  if (previous) {
    urlActivityOverrides.delete(view);
    view._activity = previous.activity;
    view._sidebarOpen = previous.sidebarOpen;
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
      | '_activeFile'
      | '_activeResourceId'
      | '_linkedRun'
      | '_unpinnedWorkspaceRunId'
      | '_sidebarOpen'
      | '_activity'
      | '_resourcePanelOpen'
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
      | '_reviewDrawerMode'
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
    reviewDrawerMode: view._reviewDrawerMode,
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
  const fileForUrl = view._activeFile;
  const resourceForUrl = view._activeResourceId || requestedResourceFromHash();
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
    activity: view._sidebarOpen && view._activity === 'info' ? 'info' : undefined,
    tab: view._sidebarOpen && view._activity === 'changes' ? 'diff' : undefined,
    runId: runForUrl,
    contextId: contextForUrl,
    sessionView: browserViewState.get(slotSessionField),
    file: fileForUrl,
    resource: view._resourcePanelOpen ? (resourceForUrl ?? '') : '',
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

/**
 * A file chosen from the saved list while the slot still loads. The address is read when loading
 * ends, so the choice goes there, in place of the file it named.
 */
export function chooseSlotViewFileWhileLoading(view: SlotView, path: string): void {
  if (view._fileUrlReady || !isSlotViewHashForSlot(view.slotId)) return;
  const { route, params } = parseHashRoute();
  params.set('file', path);
  navigateHash(buildHash(route, params), 'replace');
}

/** Read ?file= from current hash and open it. */
export async function restoreSlotViewFileFromUrl(view: SlotView): Promise<void> {
  const file = requestedFileFromHash();
  if (!file) {
    view._openFiles = [];
    view._activeFile = '';
  } else {
    await openSlotViewFileFromUrl(view, file);
  }
  restoreSlotViewResourceFromUrl(view);
  view._fileUrlReady = true;
  syncSlotViewUrlState(view);
}

export function restoreSlotViewResourceFromUrl(view: SlotView): void {
  syncSlotViewPanelsWithUrl(view);
  view._recipeLightboxOpen = getSlotViewHashParam('recipeViewer') === '1';
  // A closed drawer keeps its selection for the next time the operator opens it.
  if (view._reviewPanelOpen) restoreSlotViewRecipeFromUrl(view);
  const resourceId = requestedResourceFromHash();
  view._activeResourceId = resourceId ?? '';
  if (resourceId) ensureSlotViewResourcePanelSelection(view, resourceId);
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
  view._reviewDrawerMode = requestedReviewDrawerModeFromHash() ?? 'primary';
  const pairIdx = Number(getSlotViewHashParam('recipeViewerPair') ?? '');
  view._recipeLightboxPairIndex = Number.isFinite(pairIdx) && pairIdx > 0 ? pairIdx : 0;
  view._recipeEvidenceCache = null;
}

export function ensureSlotViewResourcePanelSelection(
  view: SlotView,
  resourceId: string,
  attemptsLeft = 4,
): void {
  if (!resourceId || attemptsLeft <= 0) return;
  cancelSlotViewResourceRestoreRetry(view);
  requestAnimationFrame(() => {
    const panel = view.querySelector('resource-panel') as ResourcePanel | null;
    if (panel) {
      panel.activateResource(resourceId);
      if (panel.activeIds.includes(resourceId)) return;
    }
    view._resourceRestoreRetryTimer = setTimeout(() => {
      view._resourceRestoreRetryTimer = null;
      ensureSlotViewResourcePanelSelection(view, resourceId, attemptsLeft - 1);
    }, 250);
  });
}

export function cancelSlotViewResourceRestoreRetry(view: SlotView): void {
  if (!view._resourceRestoreRetryTimer) return;
  clearTimeout(view._resourceRestoreRetryTimer);
  view._resourceRestoreRetryTimer = null;
}

export async function openSlotViewFileFromUrl(view: SlotView, file: string): Promise<void> {
  if (file.startsWith('branch:')) {
    const parsed = parseBranchDiffKey(file);
    if (!parsed) return;
    const reviewSnapshot = slotViewPendingReviewSnapshot(view._linkedRun);
    const path = parsed.path;
    const base = parsed.head ? parsed.base : (reviewSnapshot?.baseSha ?? parsed.base);
    const head = parsed.head ?? reviewSnapshot?.headSha ?? 'HEAD';
    view._branchDiffBase = base;
    const cacheKey = branchDiffKey(base, head, path);
    if (view._isLive && !view._liveDiffContents.has(cacheKey)) {
      const openAsFileTab = () => {
        if (view._openFiles.some((f) => f.path === cacheKey && f.type !== 'file')) {
          view._openFiles = view._openFiles.map((f) =>
            f.path === cacheKey ? { ...f, type: 'file', pinned: true } : f,
          );
          view._activeFile = cacheKey;
          return;
        }
        view._openFile(cacheKey, 'file');
        view._pinFile(cacheKey);
      };
      const openEmptyBranchDiffAsSource = async () => {
        const loaded = await loadSlotViewGitFileContent(view, cacheKey, path, head);
        if (!loaded) {
          const state = view._workspaceReads.stateOf?.(Methods.GIT_SHOW, {
            slotId: view.slotId,
            ref: head,
            path,
          });
          if (state && isExpectedReadAbsence(state)) openAsFileTab();
          return;
        }
        openAsFileTab();
      };
      const version = view._workspaceReads.version;
      let settled = false;
      try {
        const result = await view._workspaceReads.read<GitDiffResult>(
          Methods.GIT_DIFF,
          parsed.head
            ? { slotId: view.slotId, path, base, head, target: 'head' }
            : committedReviewFileDiffRequest(view.slotId, path, base, reviewSnapshot),
          (next) => {
            if (version !== view._workspaceReads.version) return;
            if (!next.diff.trim()) {
              if (settled) void openEmptyBranchDiffAsSource();
              return;
            }
            view._liveDiffContents = new Map(view._liveDiffContents).set(cacheKey, next.diff);
          },
        );
        settled = true;
        if (!result.diff.trim()) {
          await openEmptyBranchDiffAsSource();
          return;
        }
        const next = new Map(view._liveDiffContents);
        next.set(cacheKey, result.diff);
        view._liveDiffContents = next;
      } catch (err) {
        settled = true;
        if (err instanceof WorkspaceReadCancelledError) return;
        if (err instanceof WorkspaceReadUnavailableError) {
          view._openBranchDiffFile(path, cacheKey);
          return;
        }
        const next = new Map(view._liveDiffContents);
        next.set(cacheKey, `Error: ${err instanceof Error ? err.message : 'Failed to load diff'}`);
        view._liveDiffContents = next;
      }
    }
    view._openBranchDiffFile(path, cacheKey);
    return;
  }

  await view._handleFileSelect(file);
  if (!view._openFiles.some((tab) => tab.path === file) && view._isLive) {
    const state = view._workspaceReads.stateOf?.(Methods.FS_READ, {
      slotId: view.slotId,
      path: file,
    });
    if (state && isExpectedReadAbsence(state)) {
      view._openFile(file, 'file', true);
      return;
    }
  }
  view._pinFile(file);
}
