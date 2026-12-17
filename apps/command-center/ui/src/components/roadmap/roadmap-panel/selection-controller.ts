import type { RoadmapItem, RoadmapListResult } from '@farmslot/protocol';
import { Methods, ROADMAP_GLOBAL_PROJECT, ROADMAP_UNASSIGNED_PROJECT } from '@farmslot/protocol';
import { resourceQuery, type ResourceQueryState } from '@farmslot/protocol/client-cache';

import { gateway } from '../../../gateway-client.js';
import { getResourceWorkspaceKey } from '../../../resource-cache.js';
import { type AppState, getState } from '../../../state.js';
import { tagsFromInput, tagsToInput } from '../../shared/planning-badges.js';
import {
  concretePlanningProjects,
  syncedDraftProject,
  syncedDraftTargetProjects,
} from '../../shared/planning-projects.js';
import { readStored } from '../../shared/read-current.js';
import { focusWorkInventoryRow } from '../../shared/work-inventory-table.js';
import { promotionDraftsFromRoadmapItem } from '../roadmap-panel-model.js';

import {
  loadPromotionDraftAttachments,
  loadPromptPreview,
  loadRefinementSessionStatus,
} from './artifacts-controller.js';
import {
  clearDeliveredQueries,
  loadDeliveredDetails,
  syncDeliveryDetail,
} from './delivery-controller.js';
import {
  adoptRoadmapListResult,
  getRoadmapItems,
  getRoadmapProjects,
  getSelectedRoadmapItem,
  resolveSelectedRoadmapItem,
} from './selection-model.js';
import { createRefinementPicker, type RoadmapEditorMode, type RoadmapPanelHost } from './types.js';
import { writeRoadmapUrlState } from './url-state.js';

export function syncRoadmapState(host: RoadmapPanelHost, state: AppState): void {
  const previousProjects = host._globalFilters.projects.join('\0');
  host._slots = host.slots ?? state.fleet?.slots ?? [];
  host._backlogItems = state.backlogItems;
  host._workGraphs = state.workGraphs;
  host._globalFilters = state.globalFilters;
  if (host.items) {
    host._allItems = host.items;
    const visibleItems = getRoadmapItems(host);
    const selected = resolveSelectedRoadmapItem(host, visibleItems);
    if (!selected || host._editHash !== selected.fileHash) {
      syncRoadmapEditor(host, selected);
      writeRoadmapUrlState(host);
    }
  }
  if (previousProjects !== host._globalFilters.projects.join('\0')) {
    syncGlobalProjectFilters(host, state);
  }
}

function syncGlobalProjectFilters(host: RoadmapPanelHost, state: AppState): void {
  if (host._deliveredExpanded) loadDeliveredDetails(host);
  const globalProjects = concretePlanningProjects(state.globalFilters.projects);
  // Multi-project filters set owner to `global` for coordination but do NOT
  // pre-fill every filtered farm as targetProjects — silent multi-target
  // inheritance forced N backlog drafts for framework-only ideas. Fan-out
  // is operator-explicit (or a single concrete filter).
  host._newTargetProjects = syncedDraftTargetProjects({
    currentTargets: host._newTargetProjects,
    concreteGlobalProjects: globalProjects,
    preserveCurrentTargets: host._newTargetProjectsTouched,
  });
  if (globalProjects.length > 1) {
    host._newProject = ROADMAP_GLOBAL_PROJECT;
  } else if (globalProjects.length === 1) {
    host._newProject = globalProjects[0]!;
  } else {
    host._newProject = syncedDraftProject({
      currentProject: host._newProject,
      availableProjects: getRoadmapProjects(host),
      globalProjects,
      fallbackProjects: [ROADMAP_UNASSIGNED_PROJECT],
    });
  }
  if (host._allItems.length > 0 && (host.items !== null || host._listQuery.ready)) {
    const visibleItems = getRoadmapItems(host);
    if (!visibleItems.some((item) => item.id === host._selectedId)) {
      syncRoadmapEditor(host, resolveSelectedRoadmapItem(host, visibleItems));
      writeRoadmapUrlState(host);
    }
  }
}

export function syncRoadmapEditor(host: RoadmapPanelHost, item: RoadmapItem | null): void {
  if (!item) {
    host._detailQuery.setQuery(undefined);
    host._selectedId = '';
    host._deliveryDetail = null;
    host._editorMode = 'view';
    host._editTitle = '';
    host._editProject = '';
    host._editTargetProjects = [];
    host._editStage = 'rough';
    host._editTags = '';
    host._editBody = '';
    host._editHash = '';
    host._refinementPicker = createRefinementPicker();
    host._refineCommand = '';
    host._refineSafetyTier = '';
    host._refineTransport = '';
    host._refineTransport = '';
    host._refinementSessionLoading = '';
    host._existingRefinementSession = null;
    host._promotionDrafts = [];
    host._promotionDraftAttachments = [];
    host._promotionDraftModalIndex = -1;
    host._promotionDraftModalMode = 'view';
    host._promotionOpen = false;
    host._promptViewerPath = '';
    return;
  }
  host._selectedId = item.id;
  syncDeliveryDetail(host, item.id);
  host._editTitle = item.title;
  host._editProject = item.project;
  host._editTargetProjects = item.targetProjects ?? [];
  host._editStage = item.stage;
  host._editTags = tagsToInput(item.tags);
  host._editBody = item.body;
  host._editHash = item.fileHash;
  host._refinementPicker = createRefinementPicker();
  host._refineCommand = '';
  host._refineSafetyTier = '';
  host._refineTransport = '';
  host._refinementSessionLoading = '';
  host._existingRefinementSession = null;
  host._promotionDrafts = promotionDraftsFromRoadmapItem(item);
  if (host._promotionDraftModalIndex >= host._promotionDrafts.length) {
    host._promotionDraftModalIndex = -1;
    host._promotionDraftModalMode = 'view';
  }
  host._promotionDraftAttachments = [];
  if (host._runnerPickerOpen && !host.items) void loadRefinementSessionStatus(host, item);
  if (!host.items && (host._promotionOpen || item.stage === 'refined')) {
    void loadPromotionDraftAttachments(host, item);
  }
  if (
    !host.items &&
    item.refinementPromptPath &&
    !host._promptPreviews[item.refinementPromptPath]
  ) {
    void loadPromptPreview(host, item.refinementPromptPath);
  }
}

export function adoptListObservation(
  host: RoadmapPanelHost,
  state: ResourceQueryState<RoadmapListResult>,
): void {
  if (host.items) return;
  if (host._filterSearch.trim() && state.data) return;
  if (!state.data) {
    host._allItems = [];
    host._deliverySummaries = [];
    host._detailQuery.setQuery(undefined);
    clearDeliveredQueries(host);
    if (host._listQuery.ready) syncRoadmapEditor(host, null);
    return;
  }
  adoptListResult(host, state.data);
}

function adoptListResult(host: RoadmapPanelHost, result: RoadmapListResult): void {
  adoptRoadmapListResult(host, result, {
    getVisibleItems: () => getRoadmapItems(host),
    syncEditor: (item) => syncRoadmapEditor(host, item),
    syncDeliveryDetail: (id) => syncDeliveryDetail(host, id),
    writeUrlState: () => writeRoadmapUrlState(host),
    loadDeliveredDetails: () => loadDeliveredDetails(host),
  });
}

export function followRoadmapMutation(
  host: RoadmapPanelHost,
  item: RoadmapItem,
  generation: number,
): void {
  if (generation !== host._selectionGeneration) return;
  host._pendingSelection = { itemId: item.id, generation, fileHash: item.fileHash };
  const result = host._listQuery.state.data;
  if (result) adoptListResult(host, result);
}

export async function refreshRoadmapList(host: RoadmapPanelHost): Promise<void> {
  if (host.items) {
    syncRoadmapState(host, getState());
    return;
  }
  const generation = ++host._listGeneration;
  const search = host._filterSearch.trim();
  const params = {
    ...(host._filterProject !== 'all' ? { project: host._filterProject } : {}),
    ...(host._filterStage !== 'all' ? { stage: host._filterStage } : {}),
    ...(host._filterTags.trim() ? { tags: tagsFromInput(host._filterTags) } : {}),
    includeArchived: host._includeArchived,
  };
  if (!search) {
    host._listQuery.setQuery(resourceQuery(Methods.ROADMAP_LIST, params));
    adoptListObservation(host, host._listQuery.state);
    return;
  }
  // Searches are explicit, nonpersisted operations. The shared collection remains the command prerequisite.
  host._listQuery.setQuery(resourceQuery(Methods.ROADMAP_LIST, params));
  const workspace = getResourceWorkspaceKey();
  const epoch = gateway.connectionEpoch;
  host._busy = 'search';
  try {
    const applyStored = (result: RoadmapListResult) => {
      if (
        generation !== host._listGeneration ||
        workspace !== getResourceWorkspaceKey() ||
        epoch !== gateway.connectionEpoch
      ) {
        return;
      }
      adoptListResult(host, result);
    };
    applyStored(
      await readStored<RoadmapListResult>(
        resourceQuery<RoadmapListResult>(Methods.ROADMAP_LIST, {
          ...params,
          search,
        }),
        applyStored,
      ),
    );
  } catch (error) {
    if (generation === host._listGeneration && workspace === getResourceWorkspaceKey()) {
      host._error = (error as Error).message;
    }
  } finally {
    if (generation === host._listGeneration) host._busy = '';
  }
}

export function selectRoadmapItem(
  host: RoadmapPanelHost,
  item: RoadmapItem,
  mode: RoadmapEditorMode = 'view',
): void {
  host._selectionGeneration++;
  host._selectionDismissed = false;
  syncRoadmapEditor(host, item);
  host._editorMode = mode;
  host._forceInventoryList = false;
  writeRoadmapUrlState(host);
}

export function backToInventoryList(host: RoadmapPanelHost): void {
  host._forceInventoryList = true;
}

export function deselectRoadmapItem(host: RoadmapPanelHost): void {
  const id = host._selectedId;
  host._selectionGeneration++;
  host._selectionDismissed = true;
  syncRoadmapEditor(host, null);
  writeRoadmapUrlState(host);
  void host.updateComplete.then(() => focusWorkInventoryRow(host.renderRoot, id));
}

export function setEditorMode(host: RoadmapPanelHost, mode: RoadmapEditorMode): void {
  host._editorMode = mode;
  writeRoadmapUrlState(host);
}

export function openRunnerPicker(host: RoadmapPanelHost): void {
  host._runnerPickerOpen = true;
  const selected = getSelectedRoadmapItem(host);
  if (selected) void loadRefinementSessionStatus(host, selected);
  writeRoadmapUrlState(host);
}

export function setRunnerPickerOpen(host: RoadmapPanelHost, open: boolean): void {
  host._runnerPickerOpen = open;
  writeRoadmapUrlState(host);
}

export function setPromotionOpen(host: RoadmapPanelHost, open: boolean): void {
  host._promotionOpen = open;
  if (!open) {
    host._promotionDraftModalIndex = -1;
    host._promotionDraftModalMode = 'view';
  }
  const selected = getSelectedRoadmapItem(host);
  if (open && selected) void loadPromotionDraftAttachments(host, selected);
  writeRoadmapUrlState(host);
}
