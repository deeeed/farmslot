import type { WorkGraphProjection } from '@farmslot/protocol';

import {
  sortInventoryRows,
  type WorkInventorySortDirection,
} from '../shared/work-inventory-table.js';

export const WORK_GRAPH_SORT_KEYS = [
  'status',
  'project',
  'id',
  'title',
  'progress',
  'active',
  'blocked',
  'updated',
] as const;
export type WorkGraphSortKey = (typeof WORK_GRAPH_SORT_KEYS)[number];
export type WorkGraphSortDirection = WorkInventorySortDirection;

export interface WorkGraphInventoryStats {
  total: number;
  active: number;
  blocked: number;
  progress: number;
}

const AUTO_OPEN_STATUS_RANK: Record<string, number> = {
  active: 0,
  running: 0,
  waiting: 0,
  'needs-attention': 0,
  planning: 1,
  paused: 1,
  failed: 2,
  done: 3,
  completed: 3,
  archived: 4,
};

export function workGraphAutoOpenRank(status: string): number {
  return AUTO_OPEN_STATUS_RANK[status] ?? 5;
}

/**
 * Order graphs for direct-canvas auto-open and the inline switcher:
 * live graphs (`active`/`running`/`waiting`/`needs-attention`) first, then
 * `planning`/`paused`, then `failed`, then `done`/`completed`/`archived`,
 * breaking ties by most recently updated timestamp (then id).
 */
export function orderWorkGraphsForAutoOpen(
  graphs: readonly WorkGraphProjection[],
): WorkGraphProjection[] {
  return [...graphs].sort((a, b) => {
    const rankDiff = workGraphAutoOpenRank(a.graph.status) - workGraphAutoOpenRank(b.graph.status);
    if (rankDiff !== 0) return rankDiff;
    const updatedDiff = b.graph.updatedAt.localeCompare(a.graph.updatedAt);
    if (updatedDiff !== 0) return updatedDiff;
    return a.graph.id.localeCompare(b.graph.id);
  });
}

export function pickBestActiveWorkGraph(
  graphs: readonly WorkGraphProjection[],
): WorkGraphProjection | null {
  return orderWorkGraphsForAutoOpen(graphs)[0] ?? null;
}

export function workGraphInventoryStats(graph: WorkGraphProjection): WorkGraphInventoryStats {
  const total = graph.nodes.length;
  let active = 0;
  let blocked = 0;
  let done = 0;
  for (const node of graph.nodes) {
    if (node.status === 'running' || node.status === 'ready' || node.status === 'queued') {
      active += 1;
    }
    if (
      node.status === 'waiting' ||
      node.status === 'failed' ||
      node.status === 'needs-attention' ||
      node.status === 'gated'
    ) {
      blocked += 1;
    }
    if (node.status === 'succeeded' || node.status === 'skipped') {
      done += 1;
    }
  }
  const progress = total === 0 ? 0 : Math.round((done / total) * 100);
  return { total, active, blocked, progress };
}

function sortValue(graph: WorkGraphProjection, key: WorkGraphSortKey): string | number {
  const stats = workGraphInventoryStats(graph);
  switch (key) {
    case 'status':
      return graph.graph.status;
    case 'project':
      return graph.graph.project;
    case 'id':
      return graph.graph.id;
    case 'title':
      return graph.graph.title;
    case 'progress':
      return stats.progress;
    case 'active':
      return stats.active;
    case 'blocked':
      return stats.blocked;
    case 'updated':
      return graph.graph.updatedAt;
  }
}

export function sortWorkGraphInventory(
  graphs: readonly WorkGraphProjection[],
  key: WorkGraphSortKey,
  direction: WorkGraphSortDirection,
): WorkGraphProjection[] {
  return sortInventoryRows(
    graphs,
    (graph) => sortValue(graph, key),
    direction,
    (graph) => graph.graph.id,
  );
}

function isGraphProjectionList(
  items: readonly WorkGraphProjection[] | readonly string[],
): items is readonly WorkGraphProjection[] {
  return items.length > 0 && typeof items[0] !== 'string';
}

/**
 * Resolve selected graph id directly onto the best active graph whenever at
 * least one graph is available (no mandatory inventory-first click). Callers
 * still provide an explicit `All plans (N)` toggle to browse the full table.
 */
export function resolveWorkGraphSelection(
  graphsOrIds: readonly WorkGraphProjection[] | readonly string[],
  selectedId: string,
): { selectedId: string; autoSelected: boolean } {
  if (graphsOrIds.length === 0) return { selectedId: '', autoSelected: false };
  if (isGraphProjectionList(graphsOrIds)) {
    if (selectedId && graphsOrIds.some((graph) => graph.graph.id === selectedId)) {
      return { selectedId, autoSelected: false };
    }
    const best = pickBestActiveWorkGraph(graphsOrIds);
    return { selectedId: best?.graph.id ?? '', autoSelected: Boolean(best) };
  }
  if (selectedId && graphsOrIds.includes(selectedId)) {
    return { selectedId, autoSelected: false };
  }
  return { selectedId: graphsOrIds[0] ?? '', autoSelected: true };
}

export function defaultWorkGraphSortDirection(key: WorkGraphSortKey): WorkGraphSortDirection {
  return key === 'updated' || key === 'progress' || key === 'active' || key === 'blocked'
    ? 'desc'
    : 'asc';
}

/**
 * Resolve graph (and optional node) selection against the currently filtered
 * graph set. Prevents URL/hash from retaining a graph outside the project filter
 * while the canvas shows a different resolved graph.
 */
export function resolveWorkGraphHashSelection(options: {
  filteredGraphIds?: readonly string[];
  filteredGraphs?: readonly WorkGraphProjection[];
  rawGraphId: string;
  rawNodeId?: string;
  nodeExists?: (graphId: string, nodeId: string) => boolean;
}): { selectedGraphId: string; selectedNodeKey: string; changed: boolean } {
  const candidates = options.filteredGraphs ?? options.filteredGraphIds ?? [];
  // While graphs are still hydrating, keep the raw URL selection intact so a
  // microtask rewrite cannot delete deep-link params before data arrives.
  if (candidates.length === 0) {
    const rawNodeId = options.rawNodeId?.trim() ?? '';
    return {
      selectedGraphId: options.rawGraphId,
      selectedNodeKey: options.rawGraphId && rawNodeId ? `${options.rawGraphId}:${rawNodeId}` : '',
      changed: false,
    };
  }
  const { selectedId, autoSelected } = resolveWorkGraphSelection(candidates, options.rawGraphId);
  let selectedNodeKey = '';
  const rawNodeId = options.rawNodeId?.trim() ?? '';
  if (selectedId && rawNodeId) {
    const ok = options.nodeExists
      ? options.nodeExists(selectedId, rawNodeId)
      : options.rawGraphId === selectedId;
    if (ok) selectedNodeKey = `${selectedId}:${rawNodeId}`;
  }
  const changed =
    selectedId !== options.rawGraphId ||
    Boolean(rawNodeId && !selectedNodeKey) ||
    (autoSelected && !options.rawGraphId && Boolean(selectedId));
  return { selectedGraphId: selectedId, selectedNodeKey, changed };
}
