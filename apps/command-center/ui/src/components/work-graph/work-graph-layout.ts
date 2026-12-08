import type { WorkEdge, WorkGraphProjection, WorkNode } from '@farmslot/protocol';

export const WORK_GRAPH_NODE_WIDTH = 238;
export const WORK_GRAPH_NODE_HEIGHT = 118;
export const WORK_GRAPH_COLUMN_GAP = 124;
export const WORK_GRAPH_ROW_GAP = 28;
export const WORK_GRAPH_PAD_X = 32;
export const WORK_GRAPH_PAD_Y = 58;
export const WORK_GRAPH_EDGE_BADGE_HEIGHT = 20;
export const WORK_GRAPH_EDGE_BADGE_MIN_GAP_Y = 24;

export type WorkGraphEdgeBadgeKind = 'stack' | 'rebase' | 'merge' | 'after';

export interface WorkGraphEdgeBadge {
  kind: WorkGraphEdgeBadgeKind;
  text: string;
  tooltip: string;
  width: number;
  height: number;
}

export interface WorkGraphLayoutNode {
  id: string;
  node: WorkNode;
  stage: number;
  row: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface WorkGraphLayoutEdge {
  edge: WorkEdge;
  d: string;
  labelX: number;
  labelY: number;
  badge: WorkGraphEdgeBadge;
}

export interface WorkGraphStage {
  index: number;
  label: string;
  x: number;
  width: number;
}

export interface WorkGraphLayout {
  nodes: WorkGraphLayoutNode[];
  edges: WorkGraphLayoutEdge[];
  stages: WorkGraphStage[];
  width: number;
  height: number;
}

const STATUS_RANKS: Record<string, number> = {
  'needs-attention': 0,
  failed: 1,
  waiting: 2,
  gated: 3,
  running: 4,
  queued: 5,
  ready: 6,
  planned: 7,
  skipped: 8,
  succeeded: 9,
};

const EDGE_BADGE_WIDTHS: Record<WorkGraphEdgeBadgeKind, number> = {
  stack: 64,
  rebase: 74,
  merge: 70,
  after: 64,
};

interface CubicCurve {
  sx: number;
  sy: number;
  c1x: number;
  c1y: number;
  c2x: number;
  c2y: number;
  tx: number;
  ty: number;
}

interface PlacedEdgeDraft {
  edge: WorkEdge;
  from: WorkGraphLayoutNode;
  to: WorkGraphLayoutNode;
  curve: CubicCurve;
  d: string;
  badge: WorkGraphEdgeBadge;
  gutterKey: string;
  gutterLeft: number;
  gutterRight: number;
  labelX: number;
  labelY: number;
}

function statusRank(node: WorkNode): number {
  return STATUS_RANKS[node.status] ?? 10;
}

function describeEdgeCondition(edge: WorkEdge): string {
  if (edge.condition.kind === 'manual') return `manual gate (${edge.condition.gateId})`;
  if (edge.condition.kind === 'reference-status') {
    return `reference status ${edge.condition.status ?? 'satisfied'}`;
  }
  if (edge.condition.kind === 'family-done') {
    return edge.condition.outcome ? `upstream ${edge.condition.outcome}` : 'upstream completion';
  }
  if (edge.condition.kind === 'published') return 'upstream PR published';
  return edge.condition.targetRef
    ? `upstream merged into ${edge.condition.targetRef}`
    : 'upstream merged';
}

export function formatWorkGraphEdgeBadge(edge: WorkEdge): WorkGraphEdgeBadge {
  const conditionText = describeEdgeCondition(edge);
  const blockScope = edge.blocks === 'completion' ? 'Completion waits' : 'Starts';

  if (edge.unlock.kind === 'rebase-onto') {
    return {
      kind: 'rebase',
      text: '🔀 Rebase',
      tooltip: `After Rebase: ${blockScope.toLowerCase()} for ${conditionText}, then rebases via ${edge.unlock.flow}.`,
      width: EDGE_BADGE_WIDTHS.rebase,
      height: WORK_GRAPH_EDGE_BADGE_HEIGHT,
    };
  }
  if (edge.condition.kind === 'published') {
    return {
      kind: 'stack',
      text: '↳ Stack',
      tooltip: `Stacked PR: ${blockScope.toLowerCase()} once ${conditionText}, branching off upstream HEAD.`,
      width: EDGE_BADGE_WIDTHS.stack,
      height: WORK_GRAPH_EDGE_BADGE_HEIGHT,
    };
  }
  if (edge.condition.kind === 'merged') {
    return {
      kind: 'merge',
      text: '⏳ Merge',
      tooltip: `After Merge: ${blockScope.toLowerCase()} once ${conditionText}.`,
      width: EDGE_BADGE_WIDTHS.merge,
      height: WORK_GRAPH_EDGE_BADGE_HEIGHT,
    };
  }
  return {
    kind: 'after',
    text: '→ After',
    tooltip: `After Upstream: ${blockScope.toLowerCase()} after ${conditionText}.`,
    width: EDGE_BADGE_WIDTHS.after,
    height: WORK_GRAPH_EDGE_BADGE_HEIGHT,
  };
}

function evalCubic(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}

function buildEdgeCurve(from: WorkGraphLayoutNode, to: WorkGraphLayoutNode): CubicCurve {
  const sy = from.y + from.h / 2;
  const ty = to.y + to.h / 2;

  if (to.stage > from.stage) {
    const sx = from.x + from.w;
    const tx = to.x;
    const mx = (sx + tx) / 2;
    return { sx, sy, c1x: mx, c1y: sy, c2x: mx, c2y: ty, tx, ty };
  }
  if (to.stage < from.stage) {
    const sx = from.x;
    const tx = to.x + to.w;
    const mx = (sx + tx) / 2;
    return { sx, sy, c1x: mx, c1y: sy, c2x: mx, c2y: ty, tx, ty };
  }
  // Same-stage edge: route cleanly through the right-side gutter.
  const sx = from.x + from.w;
  const tx = to.x + to.w;
  const arcX = sx + WORK_GRAPH_COLUMN_GAP * 0.62;
  return { sx, sy, c1x: arcX, c1y: sy, c2x: arcX, c2y: ty, tx, ty };
}

function curveToPath(curve: CubicCurve, sameStage: boolean): string {
  if (!sameStage && Math.abs(curve.sy - curve.ty) < 8) {
    return `M ${curve.sx} ${curve.sy} L ${curve.tx} ${curve.ty}`;
  }
  return `M ${curve.sx} ${curve.sy} C ${curve.c1x} ${curve.c1y}, ${curve.c2x} ${curve.c2y}, ${curve.tx} ${curve.ty}`;
}

function gutterForEdge(
  from: WorkGraphLayoutNode,
  to: WorkGraphLayoutNode,
): {
  key: string;
  left: number;
  right: number;
} {
  if (to.stage > from.stage) {
    const left = from.x + from.w;
    return {
      key: `gutter:${from.stage}:${from.stage + 1}`,
      left,
      right: left + WORK_GRAPH_COLUMN_GAP,
    };
  }
  if (to.stage < from.stage) {
    const right = from.x;
    return {
      key: `gutter:${from.stage - 1}:${from.stage}`,
      left: right - WORK_GRAPH_COLUMN_GAP,
      right,
    };
  }
  const left = from.x + from.w;
  return {
    key: `gutter:${from.stage}:${from.stage + 1}`,
    left,
    right: left + WORK_GRAPH_COLUMN_GAP,
  };
}

function clampLabelXToGutter(
  x: number,
  badgeWidth: number,
  gutterLeft: number,
  gutterRight: number,
): number {
  const half = badgeWidth / 2;
  const minX = gutterLeft + half + 6;
  const maxX = gutterRight - half - 6;
  if (minX > maxX) return (gutterLeft + gutterRight) / 2;
  return Math.max(minX, Math.min(maxX, x));
}

function solveTForGutterX(curve: CubicCurve, targetX: number): number {
  const span = Math.abs(curve.tx - curve.sx);
  if (span < 1) return 0.5;
  const ratio = Math.abs(targetX - curve.sx) / span;
  return Math.max(0.18, Math.min(0.82, ratio));
}

function placeEdgeDrafts(
  graph: WorkGraphProjection,
  byId: Map<string, WorkGraphLayoutNode>,
): PlacedEdgeDraft[] {
  const drafts: PlacedEdgeDraft[] = [];
  for (const edge of graph.edges) {
    const from = byId.get(edge.fromNodeId);
    const to = byId.get(edge.toNodeId);
    if (!from || !to) continue;
    const curve = buildEdgeCurve(from, to);
    const sameStage = from.stage === to.stage;
    const badge = formatWorkGraphEdgeBadge(edge);
    const gutter = gutterForEdge(from, to);
    const gutterCenter = (gutter.left + gutter.right) / 2;
    const baseT = Math.abs(to.stage - from.stage) > 1 ? solveTForGutterX(curve, gutterCenter) : 0.5;
    const rawX = sameStage
      ? gutterCenter
      : evalCubic(curve.sx, curve.c1x, curve.c2x, curve.tx, baseT);
    const rawY = evalCubic(curve.sy, curve.c1y, curve.c2y, curve.ty, baseT);
    drafts.push({
      edge,
      from,
      to,
      curve,
      d: curveToPath(curve, sameStage),
      badge,
      gutterKey: gutter.key,
      gutterLeft: gutter.left,
      gutterRight: gutter.right,
      labelX: clampLabelXToGutter(rawX, badge.width, gutter.left, gutter.right),
      labelY: rawY,
    });
  }
  return drafts;
}

function staggerAndDeoverlapGutter(group: PlacedEdgeDraft[]): void {
  if (group.length <= 1) return;

  // Stagger x slightly across sibling fan-out edges while staying strictly inside the gutter.
  const bySource = new Map<string, PlacedEdgeDraft[]>();
  for (const item of group) {
    const list = bySource.get(item.from.id) ?? [];
    list.push(item);
    bySource.set(item.from.id, list);
  }
  for (const siblings of bySource.values()) {
    if (siblings.length <= 1) continue;
    siblings.sort((a, b) => a.to.y - b.to.y || a.edge.id.localeCompare(b.edge.id));
    const mid = (siblings.length - 1) / 2;
    siblings.forEach((item, index) => {
      const offsetX = (index - mid) * 14;
      item.labelX = clampLabelXToGutter(
        item.labelX + offsetX,
        item.badge.width,
        item.gutterLeft,
        item.gutterRight,
      );
    });
  }

  // Enforce vertical separation whenever two badges in the same gutter overlap horizontally.
  group.sort((a, b) => a.labelY - b.labelY || a.edge.id.localeCompare(b.edge.id));
  for (let i = 1; i < group.length; i += 1) {
    const current = group[i];
    for (let j = 0; j < i; j += 1) {
      const prev = group[j];
      const horizontalOverlap =
        Math.abs(current.labelX - prev.labelX) < (current.badge.width + prev.badge.width) / 2 + 4;
      if (horizontalOverlap && current.labelY - prev.labelY < WORK_GRAPH_EDGE_BADGE_MIN_GAP_Y) {
        current.labelY = prev.labelY + WORK_GRAPH_EDGE_BADGE_MIN_GAP_Y;
      }
    }
  }
}

function stageLabel(index: number): string {
  if (index === 0) return 'No prerequisites';
  return `Depends on depth ${index}`;
}

export function computeWorkGraphLayout(graph: WorkGraphProjection): WorkGraphLayout {
  const nodeMap = new Map(graph.nodes.map((node) => [node.id, node]));
  const inbound = new Map(graph.nodes.map((node) => [node.id, [] as WorkEdge[]]));
  for (const edge of graph.edges) {
    if (
      edge.blocks !== 'completion' &&
      nodeMap.has(edge.fromNodeId) &&
      nodeMap.has(edge.toNodeId)
    ) {
      inbound.get(edge.toNodeId)?.push(edge);
    }
  }

  const memo = new Map<string, number>();
  const depthFor = (nodeId: string, path = new Set<string>()): number => {
    const cached = memo.get(nodeId);
    if (cached !== undefined) return cached;
    if (path.has(nodeId)) return 0;

    path.add(nodeId);
    const parents = inbound.get(nodeId) ?? [];
    const depth = parents.length
      ? 1 + Math.max(...parents.map((edge) => depthFor(edge.fromNodeId, path)))
      : 0;
    path.delete(nodeId);
    memo.set(nodeId, depth);
    return depth;
  };

  const columns = new Map<number, WorkNode[]>();
  for (const node of graph.nodes) {
    const depth = depthFor(node.id);
    const list = columns.get(depth) ?? [];
    list.push(node);
    columns.set(depth, list);
  }

  const nodes: WorkGraphLayoutNode[] = [];
  for (const [stage, column] of [...columns.entries()].sort(([a], [b]) => a - b)) {
    [...column]
      .sort((a, b) => statusRank(a) - statusRank(b) || a.id.localeCompare(b.id))
      .forEach((node, row) => {
        nodes.push({
          id: node.id,
          node,
          stage,
          row,
          x: WORK_GRAPH_PAD_X + stage * (WORK_GRAPH_NODE_WIDTH + WORK_GRAPH_COLUMN_GAP),
          y: WORK_GRAPH_PAD_Y + row * (WORK_GRAPH_NODE_HEIGHT + WORK_GRAPH_ROW_GAP),
          w: WORK_GRAPH_NODE_WIDTH,
          h: WORK_GRAPH_NODE_HEIGHT,
        });
      });
  }

  const byId = new Map(nodes.map((node) => [node.id, node]));
  const drafts = placeEdgeDrafts(graph, byId);

  const byGutter = new Map<string, PlacedEdgeDraft[]>();
  for (const draft of drafts) {
    const group = byGutter.get(draft.gutterKey) ?? [];
    group.push(draft);
    byGutter.set(draft.gutterKey, group);
  }
  for (const group of byGutter.values()) {
    staggerAndDeoverlapGutter(group);
  }

  const edges: WorkGraphLayoutEdge[] = drafts.map((draft) => ({
    edge: draft.edge,
    d: draft.d,
    labelX: Math.round(draft.labelX),
    labelY: Math.round(draft.labelY),
    badge: draft.badge,
  }));

  const stageIndexes = [...columns.keys()].sort((a, b) => a - b);
  const maxStage = Math.max(0, ...stageIndexes);
  const maxRows = Math.max(1, ...[...columns.values()].map((column) => column.length));
  const baseWidth =
    WORK_GRAPH_PAD_X * 2 +
    (maxStage + 1) * WORK_GRAPH_NODE_WIDTH +
    maxStage * WORK_GRAPH_COLUMN_GAP;
  const maxEdgeRight = edges.reduce(
    (acc, item) => Math.max(acc, item.labelX + item.badge.width / 2 + WORK_GRAPH_PAD_X),
    baseWidth,
  );
  const baseHeight =
    WORK_GRAPH_PAD_Y * 2 + maxRows * WORK_GRAPH_NODE_HEIGHT + (maxRows - 1) * WORK_GRAPH_ROW_GAP;
  const maxEdgeBottom = edges.reduce(
    (acc, item) => Math.max(acc, item.labelY + item.badge.height / 2 + 24),
    baseHeight,
  );

  const stages = stageIndexes.map((index) => ({
    index,
    label: stageLabel(index),
    x: WORK_GRAPH_PAD_X + index * (WORK_GRAPH_NODE_WIDTH + WORK_GRAPH_COLUMN_GAP),
    width: WORK_GRAPH_NODE_WIDTH,
  }));

  return {
    nodes,
    edges,
    stages,
    width: Math.ceil(maxEdgeRight),
    height: Math.ceil(maxEdgeBottom),
  };
}
