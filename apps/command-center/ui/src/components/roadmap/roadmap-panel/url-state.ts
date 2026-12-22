import type { RoadmapRefineResult } from '@farmslot/protocol';

import { isClosingLayer } from '../../../utils/closing-layer.js';
import { buildHash, navigateHash, parseHashRoute } from '../../../utils/url-state.js';
import {
  applyWorkInventorySort,
  nextSortState,
  parseWorkInventorySort,
} from '../../shared/work-inventory-table.js';
import { encodeWorkerRouteParam } from '../../terminal/split-view-model.js';
import type { RoadmapSortKey } from '../roadmap-panel-model.js';

import {
  isRoadmapRoute,
  ROADMAP_DRAFT_MODE_PARAM,
  ROADMAP_DRAFT_PARAM,
  ROADMAP_ITEM_PARAM,
  ROADMAP_MODE_PARAM,
  ROADMAP_PROMOTE_PARAM,
  ROADMAP_RUNNER_PICKER_PARAM,
  ROADMAP_SORT_URL,
  type RoadmapPanelHost,
} from './types.js';

export function applyRoadmapUrlState(host: RoadmapPanelHost): void {
  if (typeof location === 'undefined') return;
  const { route, params } = parseHashRoute();
  if (!isRoadmapRoute(route, params)) return;
  const selectedParam = params.get(ROADMAP_ITEM_PARAM)?.trim() ?? '';
  host._selectedId =
    selectedParam ||
    host._selectedId ||
    (!host._selectionDismissed ? host.items?.[0]?.id : '') ||
    '';
  host._editorMode =
    host._selectedId && params.get(ROADMAP_MODE_PARAM) === 'edit' ? 'edit' : 'view';
  host._runnerPickerOpen = params.get(ROADMAP_RUNNER_PICKER_PARAM) === '1';
  const draft = Number.parseInt(params.get(ROADMAP_DRAFT_PARAM) ?? '', 10);
  host._promotionDraftModalIndex = Number.isFinite(draft) && draft >= 0 ? draft : -1;
  host._promotionOpen =
    params.get(ROADMAP_PROMOTE_PARAM) === '1' || host._promotionDraftModalIndex >= 0;
  host._promotionDraftModalMode = params.get(ROADMAP_DRAFT_MODE_PARAM) === 'edit' ? 'edit' : 'view';
  const sort = parseWorkInventorySort(params, ROADMAP_SORT_URL);
  host._sortKey = sort.key;
  host._sortDirection = sort.direction;
  if (!selectedParam && host._selectedId) queueMicrotask(() => writeRoadmapUrlState(host));
}

export function writeRoadmapUrlState(host: RoadmapPanelHost): void {
  if (typeof location === 'undefined') return;
  const { route, params } = parseHashRoute();
  if (!isRoadmapRoute(route, params)) return;
  if (host._selectedId) params.set(ROADMAP_ITEM_PARAM, host._selectedId);
  else params.delete(ROADMAP_ITEM_PARAM);
  if (host._selectedId && host._editorMode === 'edit') params.set(ROADMAP_MODE_PARAM, 'edit');
  else params.delete(ROADMAP_MODE_PARAM);
  if (host._runnerPickerOpen) params.set(ROADMAP_RUNNER_PICKER_PARAM, '1');
  else params.delete(ROADMAP_RUNNER_PICKER_PARAM);
  if (host._promotionOpen) params.set(ROADMAP_PROMOTE_PARAM, '1');
  else params.delete(ROADMAP_PROMOTE_PARAM);
  if (host._promotionDraftModalIndex >= 0) {
    params.set(ROADMAP_PROMOTE_PARAM, '1');
    params.set(ROADMAP_DRAFT_PARAM, String(host._promotionDraftModalIndex));
    if (host._promotionDraftModalMode === 'edit') {
      params.set(ROADMAP_DRAFT_MODE_PARAM, 'edit');
    } else {
      params.delete(ROADMAP_DRAFT_MODE_PARAM);
    }
  } else {
    params.delete(ROADMAP_DRAFT_PARAM);
    params.delete(ROADMAP_DRAFT_MODE_PARAM);
  }
  applyWorkInventorySort(
    params,
    { key: host._sortKey, direction: host._sortDirection },
    ROADMAP_SORT_URL,
  );
  const next = buildHash(route, params);
  if (location.hash !== next) navigateHash(next, 'replace');
}

export function navigateToWorkerTerminal(worker: RoadmapRefineResult['tmuxWorker']): void {
  if (!worker) return;
  const { params } = parseHashRoute();
  params.delete(ROADMAP_ITEM_PARAM);
  params.delete(ROADMAP_MODE_PARAM);
  params.delete(ROADMAP_RUNNER_PICKER_PARAM);
  params.delete(ROADMAP_PROMOTE_PARAM);
  params.delete(ROADMAP_DRAFT_PARAM);
  params.delete(ROADMAP_DRAFT_MODE_PARAM);
  params.delete('tab');
  params.set('worker', encodeWorkerRouteParam(worker));
  navigateHash(buildHash('terminal', params));
}

export function closePromotionDraftModal(host: RoadmapPanelHost): void {
  host._promotionDraftModalIndex = -1;
  host._promotionDraftModalMode = 'view';
  writeRoadmapUrlState(host);
}

export function handleRoadmapKeydown(host: RoadmapPanelHost, event: KeyboardEvent): void {
  if (event.key !== 'Escape') return;
  if (host._promptViewerPath) {
    event.preventDefault();
    host._promptViewerPath = '';
    return;
  }
  if (host._promotionAttachmentViewer) {
    event.preventDefault();
    host._promotionAttachmentViewer = null;
    return;
  }
  if (host._promotionDraftModalIndex >= 0) {
    event.preventDefault();
    closePromotionDraftModal(host);
    return;
  }
  if (host._runnerPickerOpen) {
    event.preventDefault();
    host._runnerPickerOpen = false;
    writeRoadmapUrlState(host);
    return;
  }
  if (host._editorMode === 'edit' && !isClosingLayer()) {
    event.preventDefault();
    host._editorMode = 'view';
    writeRoadmapUrlState(host);
  }
}

export function setRoadmapSort(host: RoadmapPanelHost, key: RoadmapSortKey): void {
  const next = nextSortState({ key: host._sortKey, direction: host._sortDirection }, key, (k) =>
    k === 'updated' || k === 'promotion' ? 'desc' : 'asc',
  );
  host._sortKey = next.key;
  host._sortDirection = next.direction;
  writeRoadmapUrlState(host);
}
