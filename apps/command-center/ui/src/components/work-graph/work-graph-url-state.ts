import { buildHash, parseHashRoute } from '../../utils/url-state.js';
import { applyWorkInventorySort, parseWorkInventorySort } from '../shared/work-inventory-table.js';

import {
  WORK_GRAPH_SORT_KEYS,
  type WorkGraphSortDirection,
  type WorkGraphSortKey,
} from './work-graph-panel-model.js';

export const WORK_GRAPH_PROJECT_PARAM = 'workGraphProject';
export const WORK_GRAPH_GRAPH_PARAM = 'graph';
export const WORK_GRAPH_NODE_PARAM = 'node';
export const WORK_GRAPH_SORT_PARAM = 'wgSort';
export const WORK_GRAPH_SORT_DIRECTION_PARAM = 'wgDirection';

export const WORK_GRAPH_SORT_URL = {
  sortParam: WORK_GRAPH_SORT_PARAM,
  directionParam: WORK_GRAPH_SORT_DIRECTION_PARAM,
  validKeys: WORK_GRAPH_SORT_KEYS,
  defaultKey: 'updated' as const,
  defaultDirection: 'desc' as const,
};

export interface WorkGraphUrlState {
  selectedProject: string;
  rawGraphId: string;
  rawNodeId: string;
  sortKey: WorkGraphSortKey;
  sortDirection: WorkGraphSortDirection;
}

export interface WorkGraphUrlWriteState {
  selectedProject: string;
  selectedGraphId: string;
  selectedNodeKey: string;
  sortKey: WorkGraphSortKey;
  sortDirection: WorkGraphSortDirection;
}

export function isWorkGraphUrlRoute(route: string, params: URLSearchParams): boolean {
  return route === 'work-graphs' || (route === 'plan' && params.get('tab') === 'graph');
}

export function readWorkGraphUrlState(
  hash: string = typeof location !== 'undefined' ? location.hash : '',
): WorkGraphUrlState | null {
  const { route, params } = parseHashRoute(hash);
  if (!isWorkGraphUrlRoute(route, params)) return null;
  const sort = parseWorkInventorySort(params, WORK_GRAPH_SORT_URL);
  return {
    selectedProject: params.get(WORK_GRAPH_PROJECT_PARAM)?.trim() ?? '',
    rawGraphId: params.get(WORK_GRAPH_GRAPH_PARAM)?.trim() ?? '',
    rawNodeId: params.get(WORK_GRAPH_NODE_PARAM)?.trim() ?? '',
    sortKey: sort.key,
    sortDirection: sort.direction,
  };
}

export function buildWorkGraphUrlHash(
  state: WorkGraphUrlWriteState,
  hash: string = typeof location !== 'undefined' ? location.hash : '',
): string | null {
  const { route, params } = parseHashRoute(hash);
  if (!isWorkGraphUrlRoute(route, params)) return null;
  if (state.selectedProject) params.set(WORK_GRAPH_PROJECT_PARAM, state.selectedProject);
  else params.delete(WORK_GRAPH_PROJECT_PARAM);
  const graphId = state.selectedGraphId;
  const nodeId = state.selectedNodeKey.startsWith(`${graphId}:`)
    ? state.selectedNodeKey.slice(graphId.length + 1)
    : '';
  if (graphId) params.set(WORK_GRAPH_GRAPH_PARAM, graphId);
  else params.delete(WORK_GRAPH_GRAPH_PARAM);
  if (graphId && nodeId) params.set(WORK_GRAPH_NODE_PARAM, nodeId);
  else params.delete(WORK_GRAPH_NODE_PARAM);
  applyWorkInventorySort(
    params,
    { key: state.sortKey, direction: state.sortDirection },
    WORK_GRAPH_SORT_URL,
  );
  return buildHash(route, params);
}
