import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { WORK_GRAPH_ERROR_CODES } from '@farmslot/protocol';

const testDir = mkdtempSync(path.join(os.tmpdir(), 'farmslot-wg-stack-split-test-'));
process.env.FARMSLOT_BACKLOG_FILE = path.join(testDir, 'backlog.json');
process.env.FARMSLOT_DISPATCH_QUEUE_FILE = path.join(testDir, 'queue.json');
process.env.FARMSLOT_WORK_GRAPH_DIR = path.join(testDir, 'graphs');
process.env.FARMSLOT_RUNS_DIR = path.join(testDir, 'runs');
process.env.FARMSLOT_POOL_DIR = path.join(testDir, 'pool');
await mkdir(process.env.FARMSLOT_POOL_DIR, { recursive: true });
await import('../runtime/mock-pty.test-support.js');

import { GatewayMethodError } from '../core/method-error.js';
import { workGraphProposeStackSplit } from '../methods/work-graph.js';

import { proposeStackSplit } from './stack-split.js';

test.after(async () => {
  const queue = await import('../backlog/dispatch-queue.js');
  await queue.persistQueueNow().catch(() => undefined);
  await rm(testDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

test('proposeStackSplit builds a deterministic stacked-pr chain from explicit slices', () => {
  const first = proposeStackSplit({
    project: 'demo-app',
    ticket: 'DEMO-42',
    title: 'Multi-region cache rollout',
    pinnedSlotId: 'slot-1',
    tags: ['perf'],
    slices: [
      {
        title: 'Add cache key protocol',
        summary: 'Define cache envelope types',
        scopeHints: ['packages/protocol'],
      },
      {
        title: 'Implement cache client',
        summary: 'Add client adapter and fallback',
        scopeHints: ['services/gateway'],
      },
      { title: 'Add load tests & metrics', summary: 'Verify latency budgets' },
    ],
  });
  const second = proposeStackSplit({
    project: 'demo-app',
    ticket: 'DEMO-42',
    title: 'Multi-region cache rollout',
    pinnedSlotId: 'slot-1',
    tags: ['perf'],
    slices: [
      {
        title: 'Add cache key protocol',
        summary: 'Define cache envelope types',
        scopeHints: ['packages/protocol'],
      },
      {
        title: 'Implement cache client',
        summary: 'Add client adapter and fallback',
        scopeHints: ['services/gateway'],
      },
      { title: 'Add load tests & metrics', summary: 'Verify latency budgets' },
    ],
  });

  assert.deepEqual(first, second, 'identical inputs yield an identical deterministic preview');
  assert.equal(first.dryRun, true);
  assert.equal(first.proposal.project, 'demo-app');
  assert.equal(first.proposal.ticket, 'DEMO-42');
  assert.equal(first.proposal.nodes.length, 3);
  assert.equal(first.proposal.edges.length, 2);

  for (const [index, node] of first.proposal.nodes.entries()) {
    assert.equal(node.order, index + 1);
    assert.equal(node.batchItem.id, node.nodeId);
    assert.equal(node.batchItem.pinnedSlotId, 'slot-1');
    assert.equal(node.batchItem.laneOrder, (index + 1) * 10);
    assert.equal(node.batchItem.createBacklog?.project, 'demo-app');
    assert.ok(node.tags?.includes('stacked-pr'));
    assert.ok(node.tags?.includes('perf'));
  }

  for (const [index, edge] of first.proposal.edges.entries()) {
    assert.equal(edge.kind, 'stacked-pr');
    assert.equal(edge.unlockOn, 'pr-opened');
    assert.equal(edge.inheritBranchBase, true);
    assert.equal(edge.fromNodeId, first.proposal.nodes[index]!.nodeId);
    assert.equal(edge.toNodeId, first.proposal.nodes[index + 1]!.nodeId);
    assert.deepEqual(edge.edgeSpec.condition, { kind: 'published', trigger: 'pr-opened' });
    assert.equal(edge.edgeSpec.inheritBranchBase, true);
  }
});

test('proposeStackSplit derives deterministic slices from description bullets or maxSlices', () => {
  const fromBullets = proposeStackSplit({
    project: 'demo-app',
    ticket: 'DEMO-77',
    title: 'Billing export',
    description: '- Schema changes\n- Exporter service\n- CSV serializer\n- Integration tests',
    maxSlices: 4,
  });
  assert.equal(fromBullets.proposal.nodes.length, 4);
  assert.equal(fromBullets.proposal.edges.length, 3);
  assert.match(fromBullets.proposal.nodes[0]!.title, /Schema changes/);
  assert.match(fromBullets.proposal.nodes[3]!.title, /Integration tests/);

  const defaultDerived = proposeStackSplit({
    project: 'demo-app',
    title: 'Retry policy refactor',
  });
  assert.equal(defaultDerived.proposal.nodes.length, 3);
  assert.equal(defaultDerived.proposal.edges.length, 2);
});

test('proposeStackSplit rejects invalid or empty requests with INVALID_PARAMS', () => {
  const cases: Array<Parameters<typeof proposeStackSplit>[0]> = [
    { project: 'demo-app', title: '   ' },
    { title: 'Missing project and graphId' },
    { project: 'demo-app', title: 'Too few slices', slices: [{ title: 'Only one' }] },
    {
      project: 'demo-app',
      title: 'Too many slices',
      slices: [
        { title: 'One' },
        { title: 'Two' },
        { title: 'Three' },
        { title: 'Four' },
        { title: 'Five' },
        { title: 'Six' },
      ],
    },
    { project: 'demo-app', title: 'Blank slice', slices: [{ title: 'Valid' }, { title: '  ' }] },
    { project: 'demo-app', title: 'Bad maxSlices low', maxSlices: 1 },
    { project: 'demo-app', title: 'Bad maxSlices high', maxSlices: 6 },
    { project: 'demo-app', title: 'Bad maxSlices float', maxSlices: 2.5 },
    { graphId: 'wg_missing', title: 'Unknown graph' },
  ];

  for (const input of cases) {
    assert.throws(
      () => proposeStackSplit(input, () => undefined),
      (err: unknown) =>
        err instanceof GatewayMethodError && err.code === WORK_GRAPH_ERROR_CODES.INVALID_PARAMS,
    );
  }
});

test('workGraph.proposeStackSplit has zero side effects and applies cleanly via addNodesBatch + upsertEdge', async () => {
  const backlog = await import('../backlog/store.js');
  const queue = await import('../backlog/dispatch-queue.js');
  const runs = await import('../runs/store.js');
  const workGraph = await import('./store.js');

  await rm(process.env.FARMSLOT_BACKLOG_FILE!, { force: true });
  await rm(process.env.FARMSLOT_DISPATCH_QUEUE_FILE!, { force: true });
  await rm(process.env.FARMSLOT_WORK_GRAPH_DIR!, { recursive: true, force: true });
  await rm(process.env.FARMSLOT_RUNS_DIR!, { recursive: true, force: true });
  backlog.initBacklogStore(() => {});
  queue.initDispatchQueue(
    () => {},
    async () => {},
  );
  workGraph.initWorkGraphStore(() => {});
  await queue.resetDispatchQueueForTests();
  await backlog.loadBacklog();
  await queue.loadQueue();
  await runs.loadAllRuns();
  await workGraph.loadWorkGraphs();

  const created = await workGraph.createWorkGraph(
    { project: 'farmslot-farm', title: 'Live split target' },
    { kind: 'system' },
  );
  const graphId = created.graph.graph.id;

  // Mismatched project against graphId fails closed
  assert.throws(
    () => workGraphProposeStackSplit({ graphId, project: 'other-project', title: 'Bad project' }),
    (err: unknown) =>
      err instanceof GatewayMethodError && err.code === WORK_GRAPH_ERROR_CODES.INVALID_PARAMS,
  );

  // Preview succeeds and leaves graph & backlog completely untouched
  const preview = workGraphProposeStackSplit({
    graphId,
    ticket: 'DEMO-99',
    title: 'Split large feature',
    slices: [
      { title: 'Part 1: protocol' },
      { title: 'Part 2: gateway' },
      { title: 'Part 3: tests' },
    ],
  });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.proposal.project, 'farmslot-farm');
  assert.equal(workGraph.getWorkGraph({ graphId }).graph.nodes.length, 0);
  assert.equal(workGraph.getWorkGraph({ graphId }).graph.edges.length, 0);
  assert.equal(backlog.listBacklogItems().items.length, 0);

  // Caller applies preview via workGraph.addNodesBatch + workGraph.upsertEdge
  const batchResult = await workGraph.addWorkGraphNodesBatch(
    {
      graphId,
      items: preview.proposal.nodes.map((node) => node.batchItem),
    },
    { kind: 'system' },
  );
  assert.deepEqual(
    batchResult.createdNodeIds,
    preview.proposal.nodes.map((node) => node.nodeId),
  );
  for (const edge of preview.proposal.edges) {
    await workGraph.upsertWorkGraphEdge({ graphId, edge: edge.edgeSpec }, { kind: 'system' });
  }

  const finalGraph = workGraph.getWorkGraph({ graphId }).graph;
  assert.equal(finalGraph.nodes.length, 3);
  assert.equal(finalGraph.edges.length, 2);
  assert.equal(finalGraph.edges[0]?.inheritBranchBase, true);
  assert.deepEqual(finalGraph.edges[0]?.condition, { kind: 'published', trigger: 'pr-opened' });
  assert.deepEqual(finalGraph.nodes[1]?.upstreamBaseNodeIds, [preview.proposal.nodes[0]!.nodeId]);
  assert.deepEqual(finalGraph.nodes[2]?.upstreamBaseNodeIds, [preview.proposal.nodes[1]!.nodeId]);
});
