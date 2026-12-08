import assert from 'node:assert/strict';
import test from 'node:test';

import type { WorkEdge, WorkGraphProjection } from '@farmslot/protocol';

import {
  computeWorkGraphLayout,
  formatWorkGraphEdgeBadge,
  type WorkGraphLayoutEdge,
  type WorkGraphLayoutNode,
} from './work-graph-layout.js';

const baseTime = '2026-06-29T00:00:00.000Z';

function projection(overrides: Partial<WorkGraphProjection> = {}): WorkGraphProjection {
  return {
    graph: {
      id: 'wg_test',
      version: 1,
      project: 'farmslot-farm',
      title: 'Test graph',
      source: { kind: 'manual' },
      status: 'planning',
      defaultFailurePolicy: 'halt',
      scheduler: {},
      createdAt: baseTime,
      updatedAt: baseTime,
    },
    nodes: [
      {
        id: 'root',
        graphId: 'wg_test',
        kind: 'backlog',
        backlogItemId: 'bl_root',
        status: 'succeeded',
        waitingOn: [],
        updatedAt: baseTime,
      },
      {
        id: 'downstream',
        graphId: 'wg_test',
        kind: 'backlog',
        backlogItemId: 'bl_downstream',
        status: 'waiting',
        waitingOn: [{ kind: 'upstream', upstreamNodeId: 'root', detail: 'root must finish' }],
        updatedAt: baseTime,
      },
    ],
    edges: [
      {
        id: 'edge_root_downstream',
        graphId: 'wg_test',
        fromNodeId: 'root',
        toNodeId: 'downstream',
        condition: { kind: 'family-done', outcome: 'success' },
        required: true,
        status: 'satisfied',
        unlock: { kind: 'mark-ready' },
      },
    ],
    gates: [],
    ledger: [],
    ...overrides,
  };
}

function boxesOverlap(
  a: { x1: number; y1: number; x2: number; y2: number },
  b: { x1: number; y1: number; x2: number; y2: number },
): boolean {
  return a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
}

function badgeBox(item: WorkGraphLayoutEdge) {
  return {
    x1: item.labelX - item.badge.width / 2,
    y1: item.labelY - item.badge.height / 2,
    x2: item.labelX + item.badge.width / 2,
    y2: item.labelY + item.badge.height / 2,
  };
}

function nodeBox(node: WorkGraphLayoutNode) {
  return { x1: node.x, y1: node.y, x2: node.x + node.w, y2: node.y + node.h };
}

test('lays out dependency stages from entry nodes to downstream nodes', () => {
  const layout = computeWorkGraphLayout(projection());

  assert.deepEqual(
    layout.stages.map((stage) => stage.label),
    ['No prerequisites', 'Depends on depth 1'],
  );
  assert.equal(layout.nodes.find((node) => node.id === 'root')?.stage, 0);
  assert.equal(layout.nodes.find((node) => node.id === 'downstream')?.stage, 1);
  assert.equal(layout.edges.length, 1);
  assert.match(layout.edges[0].d, /^M /);
  assert.equal(layout.edges[0].badge.text, '→ After');
});

test('ignores edges whose endpoints are not in the projection', () => {
  const layout = computeWorkGraphLayout(
    projection({
      edges: [
        ...projection().edges,
        {
          id: 'missing',
          graphId: 'wg_test',
          fromNodeId: 'missing-node',
          toNodeId: 'downstream',
          condition: { kind: 'manual', gateId: 'review' },
          required: true,
          status: 'pending',
          unlock: { kind: 'mark-ready' },
        },
      ],
    }),
  );

  assert.equal(layout.edges.length, 1);
});

test('does not recurse forever if invalid cyclic data reaches the UI', () => {
  const layout = computeWorkGraphLayout(
    projection({
      edges: [
        ...projection().edges,
        {
          id: 'cycle',
          graphId: 'wg_test',
          fromNodeId: 'downstream',
          toNodeId: 'root',
          condition: { kind: 'manual', gateId: 'loop' },
          required: true,
          status: 'pending',
          unlock: { kind: 'mark-ready' },
        },
      ],
    }),
  );

  assert.equal(layout.nodes.length, 2);
  assert.equal(layout.edges.length, 2);
});

test('completion edges do not determine start-layout depth', () => {
  const layout = computeWorkGraphLayout(
    projection({
      nodes: [
        ...projection().nodes,
        {
          id: 'parallel',
          graphId: 'wg_test',
          kind: 'backlog',
          backlogItemId: 'bl_parallel',
          status: 'ready',
          waitingOn: [],
          updatedAt: baseTime,
        },
      ],
      edges: [
        ...projection().edges,
        {
          id: 'completion_rebase',
          graphId: 'wg_test',
          fromNodeId: 'downstream',
          toNodeId: 'parallel',
          condition: { kind: 'merged', targetRef: 'main' },
          blocks: 'completion',
          required: true,
          status: 'pending',
          unlock: { kind: 'rebase-onto', flow: 'update-branch' },
        },
      ],
    }),
  );

  assert.equal(layout.nodes.find((node) => node.id === 'parallel')?.stage, 0);
  assert.equal(layout.edges.length, 2);
  const rebaseEdge = layout.edges.find((e) => e.edge.id === 'completion_rebase');
  assert.equal(rebaseEdge?.badge.text, '🔀 Rebase');
  assert.equal(rebaseEdge?.badge.kind, 'rebase');
});

test('formatWorkGraphEdgeBadge maps semantic edge relationships to compact pills with tooltips', () => {
  const baseEdge: Omit<WorkEdge, 'condition' | 'unlock'> = {
    id: 'e',
    graphId: 'wg_test',
    fromNodeId: 'a',
    toNodeId: 'b',
    required: true,
    status: 'pending',
  };

  const stack = formatWorkGraphEdgeBadge({
    ...baseEdge,
    condition: { kind: 'published' },
    unlock: { kind: 'enqueue' },
  });
  assert.equal(stack.kind, 'stack');
  assert.equal(stack.text, '↳ Stack');
  assert.match(stack.tooltip, /Stacked PR/i);

  const rebase = formatWorkGraphEdgeBadge({
    ...baseEdge,
    blocks: 'completion',
    condition: { kind: 'merged', targetRef: 'main' },
    unlock: { kind: 'rebase-onto', flow: 'update-branch' },
  });
  assert.equal(rebase.kind, 'rebase');
  assert.equal(rebase.text, '🔀 Rebase');
  assert.match(rebase.tooltip, /update-branch/i);

  const merge = formatWorkGraphEdgeBadge({
    ...baseEdge,
    condition: { kind: 'merged', targetRef: 'main' },
    unlock: { kind: 'enqueue' },
  });
  assert.equal(merge.kind, 'merge');
  assert.equal(merge.text, '⏳ Merge');
  assert.match(merge.tooltip, /merged into main/i);

  const after = formatWorkGraphEdgeBadge({
    ...baseEdge,
    condition: { kind: 'family-done', outcome: 'success' },
    unlock: { kind: 'mark-ready' },
  });
  assert.equal(after.kind, 'after');
  assert.equal(after.text, '→ After');
  assert.match(after.tooltip, /upstream success/i);
});

test('fan-out and crossing edge badges stay inside gutters with zero card or badge overlap', () => {
  const layout = computeWorkGraphLayout(
    projection({
      nodes: [
        {
          id: 'n0a',
          graphId: 'wg_test',
          kind: 'backlog',
          status: 'running',
          waitingOn: [],
          updatedAt: baseTime,
        },
        {
          id: 'n0b',
          graphId: 'wg_test',
          kind: 'backlog',
          status: 'ready',
          waitingOn: [],
          updatedAt: baseTime,
        },
        {
          id: 'n1a',
          graphId: 'wg_test',
          kind: 'backlog',
          status: 'waiting',
          waitingOn: [],
          updatedAt: baseTime,
        },
        {
          id: 'n1b',
          graphId: 'wg_test',
          kind: 'backlog',
          status: 'waiting',
          waitingOn: [],
          updatedAt: baseTime,
        },
        {
          id: 'n1c',
          graphId: 'wg_test',
          kind: 'backlog',
          status: 'waiting',
          waitingOn: [],
          updatedAt: baseTime,
        },
        {
          id: 'n2a',
          graphId: 'wg_test',
          kind: 'backlog',
          status: 'waiting',
          waitingOn: [],
          updatedAt: baseTime,
        },
      ],
      edges: [
        // 3-way fan-out from n0a + crossing edge from n0b -> n1a + multi-column skip n0a -> n2a
        {
          id: 'e1',
          graphId: 'wg_test',
          fromNodeId: 'n0a',
          toNodeId: 'n1a',
          condition: { kind: 'published' },
          required: true,
          status: 'pending',
          unlock: { kind: 'enqueue' },
        },
        {
          id: 'e2',
          graphId: 'wg_test',
          fromNodeId: 'n0a',
          toNodeId: 'n1b',
          condition: { kind: 'merged', targetRef: 'main' },
          blocks: 'completion',
          required: true,
          status: 'pending',
          unlock: { kind: 'rebase-onto', flow: 'update-branch' },
        },
        {
          id: 'e3',
          graphId: 'wg_test',
          fromNodeId: 'n0a',
          toNodeId: 'n1c',
          condition: { kind: 'merged', targetRef: 'main' },
          required: true,
          status: 'pending',
          unlock: { kind: 'enqueue' },
        },
        {
          id: 'e4',
          graphId: 'wg_test',
          fromNodeId: 'n0b',
          toNodeId: 'n1a',
          condition: { kind: 'family-done', outcome: 'success' },
          required: true,
          status: 'pending',
          unlock: { kind: 'mark-ready' },
        },
        {
          id: 'e5',
          graphId: 'wg_test',
          fromNodeId: 'n1a',
          toNodeId: 'n2a',
          condition: { kind: 'published' },
          required: true,
          status: 'pending',
          unlock: { kind: 'enqueue' },
        },
        {
          id: 'e6_skip',
          graphId: 'wg_test',
          fromNodeId: 'n0a',
          toNodeId: 'n2a',
          condition: { kind: 'merged', targetRef: 'main' },
          required: true,
          status: 'pending',
          unlock: { kind: 'mark-ready' },
        },
      ],
    }),
  );

  // Every badge must stay completely clear of every node card.
  for (const edge of layout.edges) {
    const bBox = badgeBox(edge);
    for (const node of layout.nodes) {
      assert.equal(
        boxesOverlap(bBox, nodeBox(node)),
        false,
        `Edge badge ${edge.edge.id} overlapped node ${node.id}`,
      );
    }
  }

  // No two edge badges may overlap each other.
  for (let i = 0; i < layout.edges.length; i += 1) {
    for (let j = i + 1; j < layout.edges.length; j += 1) {
      const a = layout.edges[i];
      const b = layout.edges[j];
      assert.equal(
        boxesOverlap(badgeBox(a), badgeBox(b)),
        false,
        `Edge badges ${a.edge.id} and ${b.edge.id} overlapped`,
      );
    }
  }
});
