import type { BacklogItem } from '@farmslot/protocol';
import { resolveEffectiveWorkGraphProject } from '@farmslot/protocol';
import { resolvePlanTabFromParams } from '@farmslot/protocol/surfaces/view-links';

import { buildHash, parseHashRoute } from '../../utils/url-state.js';
import { PLAN_LAYOUT_FIELD } from '../plan/plan-split-view.js';
import { applyWorkInventorySort, parseWorkInventorySort } from '../shared/work-inventory-table.js';

import {
  WORK_GRAPH_SORT_KEYS,
  type WorkGraphSortDirection,
  type WorkGraphSortKey,
} from './work-graph-panel-model.js';

export const WORK_GRAPH_PROJECT_PARAM = 'workGraphProject';
export const WORK_GRAPH_GRAPH_PARAM = 'graph';
export const WORK_GRAPH_NODE_PARAM = 'node';
export const WORK_GRAPH_VIEW_PARAM = 'view';
export const WORK_GRAPH_SORT_PARAM = 'wgSort';
export const WORK_GRAPH_SORT_DIRECTION_PARAM = 'wgDirection';

/** `list` is the plan list with no board open; `swimlanes` and `dag` open one beside it. */
export type WorkGraphCanvasViewMode = 'overview' | 'list' | 'swimlanes' | 'dag';

/** Whether this view has one plan's board open. */
export function isWorkGraphBoardView(mode: WorkGraphCanvasViewMode | undefined): boolean {
  return mode !== 'overview' && mode !== 'list';
}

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
  viewMode: WorkGraphCanvasViewMode;
  /** The open board takes the whole width instead of sharing it with the list. */
  fullBoard: boolean;
  sortKey: WorkGraphSortKey;
  sortDirection: WorkGraphSortDirection;
}

export interface WorkGraphUrlWriteState {
  selectedProject: string;
  globalProjects?: readonly string[];
  selectedGraphId: string;
  selectedNodeKey: string;
  viewMode?: WorkGraphCanvasViewMode;
  fullBoard?: boolean;
  sortKey: WorkGraphSortKey;
  sortDirection: WorkGraphSortDirection;
}

export function defaultWorkGraphViewModeForRoute(
  route: string,
  hasExplicitGraph = false,
): WorkGraphCanvasViewMode {
  if (route === 'plan') return hasExplicitGraph ? 'swimlanes' : 'overview';
  return 'dag';
}

export function parseWorkGraphViewMode(
  raw: string | null | undefined,
  route: string,
  hasExplicitGraph = false,
): WorkGraphCanvasViewMode {
  if (raw === 'overview' || raw === 'list' || raw === 'swimlanes' || raw === 'dag') return raw;
  return defaultWorkGraphViewModeForRoute(route, hasExplicitGraph);
}

export function reconcileScopedWorkGraphProject(
  globalProjects: readonly string[],
  selectedProject: string,
  scopedGraphs: readonly { graph: { project: string } }[],
): string {
  const effective = resolveEffectiveWorkGraphProject(globalProjects, selectedProject);
  return effective && scopedGraphs.some((entry) => entry.graph.project === effective)
    ? effective
    : '';
}

export function isWorkGraphUrlRoute(route: string, params: URLSearchParams): boolean {
  return route === 'plan' && resolvePlanTabFromParams(params) === 'graph';
}

export function readWorkGraphUrlState(
  hash: string = typeof location !== 'undefined' ? location.hash : '',
): WorkGraphUrlState | null {
  const { route, params } = parseHashRoute(hash);
  if (!isWorkGraphUrlRoute(route, params)) return null;
  const sort = parseWorkInventorySort(params, WORK_GRAPH_SORT_URL);
  const rawGraphId = params.get(WORK_GRAPH_GRAPH_PARAM)?.trim() ?? '';
  return {
    selectedProject: params.get(WORK_GRAPH_PROJECT_PARAM)?.trim() ?? '',
    rawGraphId,
    rawNodeId: params.get(WORK_GRAPH_NODE_PARAM)?.trim() ?? '',
    viewMode: parseWorkGraphViewMode(params.get(WORK_GRAPH_VIEW_PARAM), route, Boolean(rawGraphId)),
    fullBoard: PLAN_LAYOUT_FIELD.read(params) === 'full',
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
  const effectiveProject = resolveEffectiveWorkGraphProject(
    state.globalProjects ?? [],
    state.selectedProject,
  );
  if (effectiveProject) params.set(WORK_GRAPH_PROJECT_PARAM, effectiveProject);
  else params.delete(WORK_GRAPH_PROJECT_PARAM);
  const boardOpen = isWorkGraphBoardView(state.viewMode);
  const graphId = boardOpen ? state.selectedGraphId : '';
  const nodeId =
    boardOpen && state.selectedNodeKey.startsWith(`${graphId}:`)
      ? state.selectedNodeKey.slice(graphId.length + 1)
      : '';
  if (graphId) params.set(WORK_GRAPH_GRAPH_PARAM, graphId);
  else params.delete(WORK_GRAPH_GRAPH_PARAM);
  if (graphId && nodeId) params.set(WORK_GRAPH_NODE_PARAM, nodeId);
  else params.delete(WORK_GRAPH_NODE_PARAM);
  const defaultView = defaultWorkGraphViewModeForRoute(route, Boolean(graphId));
  if (state.viewMode && state.viewMode !== defaultView) {
    params.set(WORK_GRAPH_VIEW_PARAM, state.viewMode);
  } else {
    params.delete(WORK_GRAPH_VIEW_PARAM);
  }
  PLAN_LAYOUT_FIELD.write(params, graphId && state.fullBoard ? 'full' : 'split');
  applyWorkInventorySort(
    params,
    { key: state.sortKey, direction: state.sortDirection },
    WORK_GRAPH_SORT_URL,
  );
  return buildHash(route, params);
}

function carriedFilterParams(): URLSearchParams {
  const { params: current } = parseHashRoute();
  const params = new URLSearchParams();
  for (const key of ['projects', 'machines']) {
    const value = current.get(key);
    if (value) params.set(key, value);
  }
  return params;
}

/** `#plan` queue tab focused on a backlog item, keeping the global project/machine filters. */
export function workGraphBacklogHash(item: Pick<BacklogItem, 'id'>): string {
  const params = new URLSearchParams({ tab: 'queue' });
  for (const [key, value] of carriedFilterParams()) params.set(key, value);
  params.set('item', item.id);
  return buildHash('plan', params);
}

/** `#dispatch` scoped to the item's project unless a project filter is already active. */
export function workGraphDispatchHash(item?: Pick<BacklogItem, 'project'>): string {
  const params = carriedFilterParams();
  if (item?.project && !params.get('projects')) params.set('projects', item.project);
  return buildHash('dispatch', params);
}
