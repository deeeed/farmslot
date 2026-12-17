import type { BacklogItem, BacklogStatus } from '@farmslot/protocol';
import { resolvePlanTabFromParams } from '@farmslot/protocol/surfaces/view-links';

import { buildHash, navigateHash, parseHashRoute } from '../../../utils/url-state.js';
import {
  applyWorkInventorySort,
  nextSortState,
  parseWorkInventorySort,
} from '../../shared/work-inventory-table.js';
import {
  type BacklogSortKey,
  parseBacklogStatusFilter,
  serializeBacklogStatusFilter,
} from '../backlog-panel-model.js';

import {
  BACKLOG_CREATE_PARAM,
  BACKLOG_DISPATCH_CONFIG_PARAM,
  BACKLOG_ITEM_PARAM,
  BACKLOG_MODE_PARAM,
  BACKLOG_PROJECT_PARAM,
  BACKLOG_RUNNER_PICKER_PARAM,
  BACKLOG_SLOT_SELECTOR_PARAM,
  BACKLOG_SORT_URL,
  BACKLOG_SPEC_PARAM,
  BACKLOG_STATUS_PARAM,
  type BacklogPanelHost,
} from './types.js';

function setOrDeleteParam(params: URLSearchParams, key: string, value: string | null): void {
  if (value) params.set(key, value);
  else params.delete(key);
}

export function isBacklogUrlRoute(route: string, params: URLSearchParams): boolean {
  return route === 'plan' && resolvePlanTabFromParams(params) === 'queue';
}

export function applyUrlStateFromHash(host: BacklogPanelHost): boolean {
  if (typeof location === 'undefined') return false;
  const { route, params } = parseHashRoute();
  if (!isBacklogUrlRoute(route, params)) return false;
  const project = params.get(BACKLOG_PROJECT_PARAM);
  host._project = project?.trim() || 'all';
  host._statuses = parseBacklogStatusFilter(params.get(BACKLOG_STATUS_PARAM));
  host._selectedItemId = params.get(BACKLOG_ITEM_PARAM)?.trim() ?? '';
  host._selectedItemMode =
    host._selectedItemId && params.get(BACKLOG_MODE_PARAM) === 'edit' ? 'edit' : 'view';
  host._createPanelOpen = params.get(BACKLOG_CREATE_PARAM) === '1';
  host._slotSelectorOpen = params.get(BACKLOG_SLOT_SELECTOR_PARAM) === '1';
  host._dispatchConfigOpen =
    Boolean(host._selectedItemId) && params.get(BACKLOG_DISPATCH_CONFIG_PARAM) === '1';
  host._specViewerOpen = Boolean(host._selectedItemId) && params.get(BACKLOG_SPEC_PARAM) === '1';
  host._runnerPickerOpen =
    Boolean(host._selectedItemId) && params.get(BACKLOG_RUNNER_PICKER_PARAM) === '1';
  const sort = parseWorkInventorySort(params, BACKLOG_SORT_URL);
  host._sortKey = sort.key;
  host._sortDirection = sort.direction;
  if (host._slotSelectorOpen) host._createPanelOpen = true;
  return host._runnerPickerOpen;
}

export function writeUrlState(host: BacklogPanelHost): void {
  if (typeof location === 'undefined') return;
  const { route, params } = parseHashRoute();
  if (!isBacklogUrlRoute(route, params)) return;
  const hasSelected = Boolean(host._selectedItemId);
  setOrDeleteParam(params, BACKLOG_PROJECT_PARAM, host._project === 'all' ? null : host._project);
  setOrDeleteParam(params, BACKLOG_STATUS_PARAM, serializeBacklogStatusFilter(host._statuses));
  setOrDeleteParam(params, BACKLOG_ITEM_PARAM, host._selectedItemId || null);
  setOrDeleteParam(
    params,
    BACKLOG_MODE_PARAM,
    hasSelected && host._selectedItemMode === 'edit' ? 'edit' : null,
  );
  setOrDeleteParam(params, BACKLOG_CREATE_PARAM, host._createPanelOpen ? '1' : null);
  setOrDeleteParam(params, BACKLOG_SLOT_SELECTOR_PARAM, host._slotSelectorOpen ? '1' : null);
  setOrDeleteParam(
    params,
    BACKLOG_DISPATCH_CONFIG_PARAM,
    hasSelected && host._dispatchConfigOpen ? '1' : null,
  );
  setOrDeleteParam(params, BACKLOG_SPEC_PARAM, hasSelected && host._specViewerOpen ? '1' : null);
  setOrDeleteParam(
    params,
    BACKLOG_RUNNER_PICKER_PARAM,
    hasSelected && host._runnerPickerOpen ? '1' : null,
  );
  applyWorkInventorySort(
    params,
    { key: host._sortKey, direction: host._sortDirection },
    BACKLOG_SORT_URL,
  );
  const next = buildHash(route, params);
  if (location.hash !== next) navigateHash(next, 'replace');
}

export function setProjectFilter(host: BacklogPanelHost, project: string): void {
  host._project = project;
  writeUrlState(host);
}

export function toggleStatusFilter(host: BacklogPanelHost, status: BacklogStatus): void {
  const next = new Set(host._statuses);
  if (next.has(status)) next.delete(status);
  else next.add(status);
  host._statuses = next;
  writeUrlState(host);
}

export function setSort(host: BacklogPanelHost, key: BacklogSortKey): void {
  const next = nextSortState({ key: host._sortKey, direction: host._sortDirection }, key, (k) =>
    k === 'activity' || k === 'updated' ? 'desc' : 'asc',
  );
  host._sortKey = next.key;
  host._sortDirection = next.direction;
  writeUrlState(host);
}

export function workGraphHash(item: BacklogItem): string {
  const { params: current } = parseHashRoute();
  const params = new URLSearchParams();
  for (const key of ['projects', 'machines']) {
    const value = current.get(key);
    if (value) params.set(key, value);
  }
  if (item.workGraphId) params.set('graph', item.workGraphId);
  if (item.workNodeId) params.set('node', item.workNodeId);
  return buildHash('plan', params);
}

export function dispatchHash(item?: BacklogItem): string {
  const { params: current } = parseHashRoute();
  const params = new URLSearchParams();
  for (const key of ['projects', 'machines']) {
    const value = current.get(key);
    if (value) params.set(key, value);
  }
  if (item?.project && !params.get('projects')) params.set('projects', item.project);
  return buildHash('dispatch', params);
}
