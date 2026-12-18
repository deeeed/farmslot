import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  Events,
  hasUnsettledRunExecution,
  isSchedulerAuthoritativeGraph,
  isStackedPrEdge,
  isStackUnlockCondition,
  isSuccessfulRun,
  isTerminalRunStatus,
  normalizeRunTags,
  parseGitHubPullUrl,
  type Run,
  type RunStack,
  type WaitingReason,
  WORK_GRAPH_ERROR_CODES,
  type WorkEdge,
  type WorkGraph,
  type WorkGraphActionLedgerEntry,
  type WorkGraphAddEdgeParams,
  type WorkGraphAddNodeParams,
  type WorkGraphAddNodesBatchParams,
  type WorkGraphAddNodesBatchResult,
  type WorkGraphAttachRunParams,
  type WorkGraphAttachRunResult,
  type WorkGraphCreateParams,
  type WorkGraphListRpcParams,
  type WorkGraphProjection,
  type WorkGraphProposeStackSplitParams,
  type WorkGraphProposeStackSplitResult,
  type WorkGraphRemoveEdgeParams,
  type WorkGraphReorderLaneParams,
  type WorkGraphReorderLaneResult,
  type WorkGraphRetryParams,
  type WorkGraphSnapshot,
  type WorkGraphUpdateNodeParams,
  type WorkGraphUpsertEdgeParams,
  type WorkGraphUpsertEdgeResult,
  type WorkNode,
  type WorkNodeReference,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import {
  cancelGraphQueuedItem,
  enqueueRestore,
  getQueueSnapshot,
  persistQueueNow,
  removeQueueItemInternal,
} from '../backlog/dispatch-queue.js';
import {
  assertBacklogItemAttachedToWorkNode,
  attachBacklogItemToWorkNode,
  detachBacklogItemFromWorkNode,
  enqueueBacklogItem,
  getBacklogItemSnapshot,
  markBacklogItemNeedsAttention,
  markBacklogItemReady,
} from '../backlog/store.js';
import { isolatedTestPath } from '../core/isolated-test-path.js';
import { GatewayMethodError } from '../core/method-error.js';
import { publishPlanningResources } from '../resources/planning-changes.js';
import { pendingBranchMaintenance } from '../run-engine/branch-maintenance.js';
import { withRunTransition } from '../run-lifecycle/transition-coordinator.js';
import {
  commitRunGraphAttachment,
  getAllRuns,
  getRun,
  persistRunNow,
  updateRun,
} from '../runs/store.js';
import { assertNativeRunOwner } from '../security/native-worker-owner.js';
import { isWorkOriginator, type WorkOriginator } from '../security/work-originator.js';

import {
  type AttachmentDependencies,
  attachmentDependencies,
  attachmentRefusal,
} from './attach-run.js';
import {
  createWorkGraphBackgroundTicker,
  DEFAULT_WORK_GRAPH_BACKGROUND_TICK_MS,
  type WorkGraphBackgroundTickHandle,
  type WorkGraphBackgroundTickOptions,
} from './background-tick.js';
import { pauseWorkGraphGoal, refreshGoalUsage } from './goal-policy.js';
import {
  assertNoCycle,
  assertStackEdge,
  assertValidEdgeCondition,
  computeIsolatedDownstreamSkips,
  effectiveFailurePolicy,
  stackUpstreamId,
} from './graph-validation.js';
import {
  removeWorkGraphEdgeInteractive,
  upsertWorkGraphEdgeInteractive,
  type WorkGraphRecord,
} from './interactive-edges.js';
import {
  addWorkGraphNodesBatchInteractive,
  reorderWorkGraphLaneInteractive,
} from './interactive-lanes-batch.js';
import {
  isBacklogNode,
  isReferenceNode,
  isSessionNode,
  patchSessionNode,
  referenceStatusToNodeStatus,
  sessionNodeOutcome,
  syncReferenceNode,
  syncSessionNode,
} from './node-kinds.js';
import { projectWorkGraphCards, storedWorkGraphCards } from './plan-cards.js';
import { registerWorkGraphRuntime, type WorkGraphOwnerRuntime } from './runtime-registry.js';
import { addWorkGraphSessionNode, syncSessionNodeSubscriptions } from './session-nodes.js';
import { appendStackedParentObserveJobs } from './stack-restack.js';
import {
  type AppliedStackedRestackResult,
  observeAndReconcileStackedParentPr,
  type ParentPrObservation,
  reconcileParentPrObservation,
} from './stack-restack-executor.js';
import { buildStoreRestackRuntime } from './stack-restack-store-bridge.js';
import {
  readUpstreamPr,
  retargetStackedPr,
  type StackRetargetResult,
  updateStackedPrBranch,
  type UpstreamPr,
} from './stack-retarget.js';
import { proposeStackSplit } from './stack-split.js';

type BroadcastFn = (event: string, payload: unknown) => void;

const LEASE_MS = 30_000;
const graphs = new Map<string, WorkGraphRecord>();
let persistChain: Promise<void> = Promise.resolve();
let mutationTail: Promise<void> = Promise.resolve();
let broadcast: BroadcastFn | null = null;

function shouldUseIsolatedGraphDir(env: NodeJS.ProcessEnv, argv: readonly string[]): boolean {
  if (env.FARMSLOT_TEST_TMP === '1' || env.NODE_TEST_CONTEXT) return true;
  return argv.some((arg) => /(?:^|[/\\])[^/\\]+\.test\.(?:ts|tsx|js|mjs|cjs)$/.test(arg));
}

function resolveGraphDir(): string {
  const paths = currentFarmPaths('gateway');
  if (
    paths.layout === 'legacy' &&
    !paths.envOverrides.includes('FARMSLOT_WORK_GRAPH_DIR') &&
    shouldUseIsolatedGraphDir(process.env, process.argv)
  ) {
    return isolatedTestPath('farmslot-test-work-graphs');
  }
  return paths.state.workGraphs;
}

function GRAPH_DIR(): string {
  return resolveGraphDir();
}
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function initWorkGraphStore(fn: BroadcastFn): void {
  broadcast = fn;
}

async function withMutation<T>(operation: () => Promise<T>): Promise<T> {
  const previous = mutationTail;
  let release!: () => void;
  mutationTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

async function ensureDir(): Promise<void> {
  await mkdir(GRAPH_DIR(), { recursive: true });
}

function graphFile(graphId: string): string {
  if (!isSafeId(graphId)) throw new Error(`Invalid work graph id: ${graphId}`);
  const file = path.resolve(GRAPH_DIR(), `${graphId}.json`);
  const graphDir = path.resolve(GRAPH_DIR());
  if (!file.startsWith(`${graphDir}${path.sep}`))
    throw new Error(`Invalid work graph path for id: ${graphId}`);
  return file;
}

async function persistSnapshot(snapshot: WorkGraphRecord): Promise<void> {
  await ensureDir();
  const file = graphFile(snapshot.graph.id);
  const tmp = `${file}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  await writeFile(tmp, JSON.stringify(snapshot, null, 2), 'utf-8');
  await rename(tmp, file);
}

function enqueuePersist(snapshot: WorkGraphRecord): Promise<void> {
  persistChain = persistChain.catch(() => undefined).then(() => persistSnapshot(snapshot));
  return persistChain;
}

async function persistNow(snapshot: WorkGraphRecord): Promise<void> {
  await enqueuePersist(snapshot);
}

/** Drops a graph after in-flight writes settle, so no queued persist can recreate its file. */
async function removeGraphRecord(graphId: string): Promise<void> {
  const file = graphFile(graphId);
  // An earlier failed write is that write's caller's error; the delete still proceeds.
  await persistChain.then(undefined, (error: unknown) =>
    console.warn(`[work-graph] earlier write before deleting ${graphId} failed:`, error),
  );
  await rm(file, { force: true });
  graphs.delete(graphId);
  publishPlanningResources('work-graphs', graphId);
}

function emit(snapshot: WorkGraphRecord): void {
  publishPlanningResources('work-graphs', snapshot.graph.id);
  broadcast?.(Events.WORK_GRAPH_UPDATED, { graph: project(snapshot, false) });
}

function project(snapshot: WorkGraphRecord, includeCardBodies = true): WorkGraphProjection {
  return {
    graph: {
      ...snapshot.graph,
      tags: snapshot.graph.tags ? [...snapshot.graph.tags] : undefined,
      ...(snapshot.graph.retryHistory
        ? { retryHistory: snapshot.graph.retryHistory.map((entry) => ({ ...entry })) }
        : {}),
    },
    nodes: snapshot.nodes.map((node) => {
      const projected: WorkNode = {
        ...node,
        reference: node.reference ? cloneReference(node.reference) : undefined,
        tags: node.tags ? [...node.tags] : undefined,
        waitingOn: node.waitingOn.map((reason) => ({ ...reason })),
        supersededFamilyIds: node.supersededFamilyIds ? [...node.supersededFamilyIds] : undefined,
        upstreamBaseNodeIds: node.upstreamBaseNodeIds ? [...node.upstreamBaseNodeIds] : undefined,
      };
      if (node.status === 'succeeded') {
        const completion = snapshot.edges.filter(
          (edge) => edge.toNodeId === node.id && edge.blocks === 'completion',
        );
        if (
          completion.some(
            (edge) => edge.required && edge.status !== 'satisfied' && edge.status !== 'waived',
          )
        ) {
          // Execution can be complete while the graph's merge dependency remains open.
          // Keep that hold in every public projection without rewriting the Run.
          computeWaiting(projected, completion);
          projected.status = 'waiting';
        }
      }
      return projected;
    }),
    edges: snapshot.edges.map((edge) => ({
      ...edge,
      evidence: edge.evidence ? { ...edge.evidence } : undefined,
    })),
    gates: snapshot.gates.map((gate) => ({ ...gate })),
    ledger: snapshot.ledger.map((entry) => ({ ...entry })),
    ...projectWorkGraphCards(snapshot.cards, includeCardBodies),
  };
}

function cloneReference(reference: WorkNodeReference): WorkNodeReference {
  return {
    ...reference,
    labels: reference.labels ? [...reference.labels] : undefined,
  };
}

function isSafeId(input: string): boolean {
  return SAFE_ID_RE.test(input);
}

function normalizeId(prefix: string, input: string | undefined, title = ''): string {
  const explicit = input?.trim();
  if (explicit) {
    if (!isSafeId(explicit)) {
      throw new Error(
        `Invalid identifier ${explicit}; use letters, numbers, underscores, or dashes`,
      );
    }
    return explicit;
  }
  const slugBase = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const slug = slugBase.slice(0, 40);
  const suffix =
    slugBase.length > 40 ? `-${createHash('sha1').update(slugBase).digest('hex').slice(0, 8)}` : '';
  return `${prefix}_${slug || randomUUID().slice(0, 8)}${suffix}`;
}

function requireGraph(graphId: string): WorkGraphRecord {
  const snapshot = graphs.get(graphId);
  if (!snapshot) throw new Error(`Work graph not found: ${graphId}`);
  return snapshot;
}

function normalizeStoredSnapshot(raw: unknown): WorkGraphRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const snapshot = raw as WorkGraphSnapshot;
  if (!snapshot.graph?.id || snapshot.graph.version !== 1) return null;
  if (!isSafeId(snapshot.graph.id)) return null;
  if (!Array.isArray(snapshot.nodes) || !Array.isArray(snapshot.edges)) return null;
  const defaultForProject =
    typeof snapshot.graph.defaultForProject === 'string' && snapshot.graph.defaultForProject.trim()
      ? snapshot.graph.defaultForProject.trim()
      : undefined;
  return {
    graph: {
      ...snapshot.graph,
      tags: normalizeRunTags(snapshot.graph.tags),
      ...(typeof snapshot.graph.pinned === 'boolean' ? { pinned: snapshot.graph.pinned } : {}),
      ...(defaultForProject ? { defaultForProject } : {}),
      scheduler: snapshot.graph.scheduler ?? {},
      defaultFailurePolicy: snapshot.graph.defaultFailurePolicy ?? 'halt',
    },
    nodes: snapshot.nodes.map((node) => ({
      ...node,
      kind: node.kind ?? 'backlog',
      reference: node.reference ? cloneReference(node.reference) : undefined,
      waitingOn: node.waitingOn ?? [],
    })),
    edges: snapshot.edges.map((edge) => ({
      ...edge,
      required: edge.required !== false,
      blocks: edge.blocks ?? 'start',
      status: edge.status ?? 'pending',
      unlock: edge.unlock ?? { kind: 'enqueue' },
    })),
    gates: Array.isArray(snapshot.gates) ? snapshot.gates : [],
    ledger: Array.isArray(snapshot.ledger) ? snapshot.ledger : [],
    ...storedWorkGraphCards(snapshot.cards, snapshot.graph.id),
    ...(isWorkOriginator((raw as Record<string, unknown>).originator)
      ? { originator: structuredClone((raw as WorkGraphRecord).originator) }
      : {}),
  };
}

export async function loadWorkGraphs(): Promise<void> {
  graphs.clear();
  await ensureDir();
  let files: string[];
  try {
    files = await readdir(GRAPH_DIR());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  for (const file of files) {
    if (!file.endsWith('.json') || file.includes('.tmp.')) continue;
    const parsed: unknown = JSON.parse(await readFile(path.join(GRAPH_DIR(), file), 'utf-8'));
    const snapshot = normalizeStoredSnapshot(parsed);
    if (snapshot) {
      graphs.set(snapshot.graph.id, snapshot);
    }
  }
}

function restampWorkGraph(snapshot: WorkGraphRecord, originator: WorkOriginator | undefined): void {
  if (originator) snapshot.originator = structuredClone(originator);
}

function requireWorkGraphOriginator(snapshot: WorkGraphRecord): WorkOriginator {
  if (!snapshot.originator) {
    throw new Error(
      `Work graph '${snapshot.graph.title || snapshot.graph.id}' has no WorkOriginator; ` +
        'the post-provenance record is corrupt and cannot schedule work.',
    );
  }
  return structuredClone(snapshot.originator);
}

export async function createWorkGraph(
  params: WorkGraphCreateParams,
  originator: WorkOriginator,
): Promise<{ graph: WorkGraphProjection }> {
  return withMutation(async () => {
    const projectName = params.project?.trim();
    if (!projectName) throw new Error('workGraph.create requires project');
    if (!params.title?.trim()) throw new Error('workGraph.create requires title');
    const defaultForProject = params.defaultForProject?.trim() || undefined;
    if (defaultForProject && defaultForProject !== projectName) {
      throw new GatewayMethodError(
        WORK_GRAPH_ERROR_CODES.INVALID_PARAMS,
        `defaultForProject (${defaultForProject}) must match graph project (${projectName})`,
      );
    }
    const now = new Date().toISOString();
    const id = normalizeId('wg', params.id, params.title);
    if (graphs.has(id)) throw new Error(`Work graph already exists: ${id}`);
    if (defaultForProject) {
      for (const existing of graphs.values()) {
        if (existing.graph.defaultForProject === defaultForProject) {
          delete existing.graph.defaultForProject;
          existing.graph.updatedAt = now;
          await persistNow(existing);
          emit(existing);
        }
      }
    }
    const graph: WorkGraph = {
      id,
      version: 1,
      project: projectName,
      title: params.title.trim(),
      source: params.source ?? { kind: 'manual' },
      ...(normalizeRunTags(params.tags).length ? { tags: normalizeRunTags(params.tags) } : {}),
      ...(params.pinned ? { pinned: true } : {}),
      ...(defaultForProject ? { defaultForProject } : {}),
      status: 'planning',
      defaultFailurePolicy: params.defaultFailurePolicy ?? 'halt',
      scheduler: {},
      createdAt: now,
      updatedAt: now,
    };
    const snapshot: WorkGraphRecord = {
      graph,
      nodes: [],
      edges: [],
      gates: [],
      ledger: [],
      originator: structuredClone(originator),
    };
    graphs.set(id, snapshot);
    await persistNow(snapshot);
    emit(snapshot);
    return { graph: project(snapshot) };
  });
}

export function listWorkGraphs(params: WorkGraphListRpcParams = {}): {
  graphs: WorkGraphProjection[];
} {
  const tagFilter = normalizeRunTags(params.tags);
  const filtered = [...graphs.values()].filter((snapshot) => {
    if (params.project && snapshot.graph.project !== params.project) return false;
    if (params.status && snapshot.graph.status !== params.status) return false;
    if (!params.includeArchived && snapshot.graph.status === 'archived') return false;
    if (params.pinnedOnly && !snapshot.graph.pinned) return false;
    if (params.defaultForProject && snapshot.graph.defaultForProject !== params.defaultForProject)
      return false;
    if (tagFilter.length) {
      const graphTags = new Set(normalizeRunTags(snapshot.graph.tags));
      if (!tagFilter.every((tag) => graphTags.has(tag))) return false;
    }
    if (params.nativeSessionId)
      return snapshot.nodes.some((n) => n.session?.nativeSessionId === params.nativeSessionId);
    return true;
  });
  return { graphs: filtered.map((snapshot) => project(snapshot, false)) };
}

export function getWorkGraph(params: { graphId: string }, includeCards = true) {
  return { graph: project(requireGraph(params.graphId), includeCards) };
}

export function workGraphRecordOriginator(graphId: string): WorkOriginator | undefined {
  const originator = graphs.get(graphId)?.originator;
  return originator ? structuredClone(originator) : undefined;
}

function assertBacklogAvailableForNode(backlogItemId: string, graphId: string): void {
  const liveGraphs = [...graphs.values()].filter(
    (snapshot) => snapshot.graph.status !== 'archived',
  );
  for (const snapshot of liveGraphs) {
    if (snapshot.graph.id === graphId) continue;
    const existing = snapshot.nodes.find((node) => node.backlogItemId === backlogItemId);
    if (existing) {
      throw new Error(
        `Backlog item ${backlogItemId} is already attached to work graph ${snapshot.graph.id}`,
      );
    }
  }
}

export async function addWorkGraphNode(
  params: WorkGraphAddNodeParams,
  originator?: WorkOriginator,
): Promise<{ graph: WorkGraphProjection }> {
  return withMutation(async () => {
    const snapshot = requireGraph(params.graphId);
    if (params.kind === 'session') return addWorkGraphSessionNode(snapshot, params, originator);
    if (snapshot.graph.status !== 'planning')
      throw new Error('workGraph.addNode requires planning status');
    const kind = params.kind ?? (params.reference ? 'reference' : 'backlog');
    if (kind === 'reference') {
      if (params.backlogItemId) throw new Error('Reference work nodes cannot set backlogItemId');
      if (!params.reference?.title?.trim() || !params.reference.ref?.trim()) {
        throw new Error('Reference work nodes require reference.title and reference.ref');
      }
      if (!params.reference.status) {
        throw new Error('Reference work nodes require reference.status');
      }
    } else if (!params.backlogItemId) {
      throw new Error('Backlog work nodes require backlogItemId');
    }
    const backlogItem = params.backlogItemId
      ? getBacklogItemSnapshot(params.backlogItemId)
      : undefined;
    if (kind === 'backlog') {
      if (snapshot.nodes.some((node) => node.backlogItemId === params.backlogItemId)) {
        throw new Error(`Backlog item ${params.backlogItemId} is already attached to this graph`);
      }
      assertBacklogAvailableForNode(params.backlogItemId!, params.graphId);
      if (!backlogItem) throw new Error(`Backlog item not found: ${params.backlogItemId}`);
    }
    const title = kind === 'reference' ? params.reference!.title : backlogItem!.title;
    const implicitIdSeed =
      kind === 'reference'
        ? `${title}-${params.reference!.kind}-${params.reference!.ref}`
        : `${title}-${backlogItem!.id}`;
    const nodeId = normalizeId('wn', params.id, implicitIdSeed);
    if (snapshot.nodes.some((node) => node.id === nodeId))
      throw new Error(`Work node already exists: ${nodeId}`);
    const now = new Date().toISOString();
    const node: WorkNode = {
      id: nodeId,
      graphId: snapshot.graph.id,
      kind,
      ...(backlogItem ? { backlogItemId: backlogItem.id } : {}),
      ...(kind === 'reference'
        ? {
            reference: {
              ...params.reference!,
              title: params.reference!.title.trim(),
              ref: params.reference!.ref.trim(),
              status: params.reference!.status,
              labels: normalizeRunTags(params.reference!.labels),
            },
          }
        : {}),
      ...(normalizeRunTags(params.tags ?? backlogItem?.tags).length
        ? { tags: normalizeRunTags(params.tags ?? backlogItem?.tags) }
        : {}),
      status: 'planned',
      waitingOn: [],
      ...(params.onFailure ? { onFailure: params.onFailure } : {}),
      updatedAt: now,
    };
    if (backlogItem) {
      await attachBacklogItemToWorkNode(
        {
          itemId: backlogItem.id,
          graphId: snapshot.graph.id,
          nodeId,
        },
        originator,
      );
    }
    snapshot.nodes.push(node);
    snapshot.graph.updatedAt = now;
    restampWorkGraph(snapshot, originator);
    await persistNow(snapshot);
    emit(snapshot);
    return { graph: project(snapshot) };
  });
}

export async function addWorkGraphEdge(
  params: WorkGraphAddEdgeParams,
  originator?: WorkOriginator,
): Promise<{ graph: WorkGraphProjection }> {
  return withMutation(async () => {
    const snapshot = requireGraph(params.graphId);
    if (snapshot.graph.status !== 'planning')
      throw new Error('workGraph.addEdge requires planning status');
    const fromNode = snapshot.nodes.find((node) => node.id === params.fromNodeId);
    if (!fromNode) throw new Error(`fromNode not found: ${params.fromNodeId}`);
    const toNode = snapshot.nodes.find((node) => node.id === params.toNodeId);
    if (!toNode) throw new Error(`toNode not found: ${params.toNodeId}`);
    assertValidEdgeCondition(params.condition, fromNode);
    const stackedEdge = isStackedPrEdge({
      condition: params.condition,
      inheritBranchBase: params.inheritBranchBase,
    });
    if (stackedEdge) assertStackEdge(snapshot, fromNode, toNode, backlogProject);
    const edge: WorkEdge = {
      id: normalizeId('we', params.id, `${params.fromNodeId}-${params.toNodeId}`),
      graphId: snapshot.graph.id,
      fromNodeId: params.fromNodeId,
      toNodeId: params.toNodeId,
      condition: params.condition,
      blocks: params.blocks ?? 'start',
      required: params.required !== false,
      ...(params.inheritBranchBase !== undefined
        ? { inheritBranchBase: params.inheritBranchBase }
        : {}),
      status: 'pending',
      unlock: params.unlock ?? { kind: 'enqueue' },
    };
    const candidate = { ...snapshot, edges: [...snapshot.edges, edge] };
    assertNoCycle(candidate);
    snapshot.edges.push(edge);
    if (stackedEdge) toNode.upstreamBaseNodeIds = [fromNode.id];
    snapshot.graph.updatedAt = new Date().toISOString();
    restampWorkGraph(snapshot, originator);
    await persistNow(snapshot);
    emit(snapshot);
    return { graph: project(snapshot) };
  });
}

function storeRuntime(): WorkGraphOwnerRuntime {
  return {
    allGraphs: () => [...graphs.values()],
    findGraph: (graphId) => graphs.get(graphId),
    removeGraphRecord,
    withMutation,
    requireGraph,
    normalizeId,
    assertBacklogAvailableForNode,
    restampWorkGraph,
    persistNow,
    emit,
    project,
    schedulerTick: (params) => schedulerTick(params),
    referenceStatusToNodeStatus,
  };
}
registerWorkGraphRuntime(storeRuntime);

export function proposeWorkGraphStackSplit(
  params: WorkGraphProposeStackSplitParams,
): WorkGraphProposeStackSplitResult {
  return proposeStackSplit(params, (graphId) => graphs.get(graphId));
}

const stackRestackRuntime = () =>
  buildStoreRestackRuntime({
    graphs,
    withMutation,
    persistGraph: persistNow,
    emitGraph: emit,
    allRuns: getAllRuns,
    getRun,
    updateRun,
    persistRun: persistRunNow,
    retargetPr: stackRetargeter,
    enqueueRestore,
    emitRunUpdated: (run) => broadcast?.(Events.RUN_UPDATED, { run }),
  });

export const reconcileStackedChildrenForParentPr = (
  observation: ParentPrObservation,
): Promise<AppliedStackedRestackResult[]> =>
  reconcileParentPrObservation(observation, stackRestackRuntime());

export function upsertWorkGraphEdge(
  params: WorkGraphUpsertEdgeParams,
  originator?: WorkOriginator,
): Promise<WorkGraphUpsertEdgeResult> {
  return upsertWorkGraphEdgeInteractive(storeRuntime(), params, originator);
}

export function removeWorkGraphEdge(
  params: WorkGraphRemoveEdgeParams,
  originator?: WorkOriginator,
): Promise<{ graph: WorkGraphProjection }> {
  return removeWorkGraphEdgeInteractive(storeRuntime(), params, originator);
}

export function reorderWorkGraphLane(
  params: WorkGraphReorderLaneParams,
  originator?: WorkOriginator,
): Promise<WorkGraphReorderLaneResult> {
  return reorderWorkGraphLaneInteractive(storeRuntime(), params, originator);
}

export function addWorkGraphNodesBatch(
  params: WorkGraphAddNodesBatchParams,
  originator?: WorkOriginator,
): Promise<WorkGraphAddNodesBatchResult> {
  return addWorkGraphNodesBatchInteractive(storeRuntime(), params, originator);
}

export async function removeWorkGraphNode(
  params: {
    graphId: string;
    nodeId: string;
  },
  originator?: WorkOriginator,
): Promise<{ graph: WorkGraphProjection }> {
  return withMutation(async () => {
    const snapshot = requireGraph(params.graphId);
    if (snapshot.graph.status !== 'planning') {
      throw new Error('workGraph.removeNode requires planning status');
    }
    const nodeIndex = snapshot.nodes.findIndex((node) => node.id === params.nodeId);
    if (nodeIndex < 0) throw new Error(`Work node not found: ${params.nodeId}`);
    const node = snapshot.nodes[nodeIndex]!;
    if (
      snapshot.graph.retryHistory?.length &&
      (node.currentRootRunId ||
        node.currentFamilyId ||
        node.latestRunId ||
        snapshot.ledger.some((entry) => entry.nodeId === node.id) ||
        getQueueSnapshot().some(
          (entry) => entry.workGraphId === params.graphId && entry.workNodeId === node.id,
        ) ||
        (node.backlogItemId && getBacklogItemSnapshot(node.backlogItemId)?.runId))
    )
      throw new Error('Cannot remove a retried graph node with retained execution facts');
    if (node.backlogItemId) {
      assertBacklogItemAttachedToWorkNode({
        itemId: node.backlogItemId,
        graphId: snapshot.graph.id,
        nodeId: node.id,
      });
    }
    const previousNodes = snapshot.nodes;
    const previousEdges = snapshot.edges;
    snapshot.nodes = snapshot.nodes.filter((candidate) => candidate.id !== params.nodeId);
    snapshot.edges = snapshot.edges.filter(
      (edge) => edge.fromNodeId !== params.nodeId && edge.toNodeId !== params.nodeId,
    );
    snapshot.graph.updatedAt = new Date().toISOString();
    try {
      if (node.backlogItemId) {
        await detachBacklogItemFromWorkNode(
          {
            itemId: node.backlogItemId,
            graphId: snapshot.graph.id,
            nodeId: node.id,
          },
          originator,
        );
      }
      restampWorkGraph(snapshot, originator);
      await persistNow(snapshot);
    } catch (err) {
      snapshot.nodes = previousNodes;
      snapshot.edges = previousEdges;
      throw err;
    }
    emit(snapshot);
    return { graph: project(snapshot) };
  });
}

export async function updateWorkGraphNode(
  params: WorkGraphUpdateNodeParams,
  originator?: WorkOriginator,
): Promise<{ graph: WorkGraphProjection }> {
  const shouldReconcile = await withMutation(async () => {
    const snapshot = requireGraph(params.graphId);
    const node = snapshot.nodes.find((candidate) => candidate.id === params.nodeId);
    if (!node) throw new Error(`Work node not found: ${params.nodeId}`);
    let referenceUpdated = false;
    patchSessionNode(node, params.session);
    if (params.status) node.status = params.status;
    if (params.reference !== undefined) {
      if (!isReferenceNode(node)) throw new Error('Only reference nodes can update reference data');
      if (params.reference === null) throw new Error('Reference nodes require reference data');
      if (!params.reference.title.trim() || !params.reference.ref.trim()) {
        throw new Error('Reference work nodes require reference.title and reference.ref');
      }
      if (!params.reference.status)
        throw new Error('Reference work nodes require reference.status');
      node.reference = {
        ...params.reference,
        title: params.reference.title.trim(),
        ref: params.reference.ref.trim(),
        labels: normalizeRunTags(params.reference.labels),
      };
      referenceUpdated = true;
      if (['waiting', 'needs-attention', 'done', 'failed'].includes(snapshot.graph.status)) {
        snapshot.graph.status = 'active';
      }
    }
    if (params.tags !== undefined) {
      const tags = params.tags === null ? [] : normalizeRunTags(params.tags);
      if (tags.length) node.tags = tags;
      else delete node.tags;
    }
    if (params.onFailure !== undefined) {
      if (params.onFailure === null) delete node.onFailure;
      else node.onFailure = params.onFailure;
    }
    if (params.baseRef !== undefined) {
      if (params.baseRef === null || !params.baseRef.trim()) delete node.baseRef;
      else node.baseRef = params.baseRef.trim();
    }
    if (params.upstreamBaseNodeIds !== undefined) {
      if (params.upstreamBaseNodeIds === null) delete node.upstreamBaseNodeIds;
      else
        node.upstreamBaseNodeIds = [
          ...new Set(params.upstreamBaseNodeIds.map((id) => id.trim()).filter(Boolean)),
        ];
    }
    node.updatedAt = new Date().toISOString();
    snapshot.graph.updatedAt = node.updatedAt;
    restampWorkGraph(snapshot, originator);
    await persistNow(snapshot);
    emit(snapshot);
    return referenceUpdated && !['planning', 'paused', 'archived'].includes(snapshot.graph.status);
  });
  if (shouldReconcile) await schedulerTick({ graphId: params.graphId });
  return { graph: project(requireGraph(params.graphId)) };
}

export async function activateWorkGraph(
  params: {
    graphId: string;
  },
  originator?: WorkOriginator,
): Promise<{ graph: WorkGraphProjection }> {
  await withMutation(async () => {
    const snapshot = requireGraph(params.graphId);
    assertNoCycle(snapshot);
    const now = new Date().toISOString();
    snapshot.graph.status = 'active';
    snapshot.graph.updatedAt = now;
    for (const node of snapshot.nodes) {
      if (isReferenceNode(node)) {
        syncReferenceNode(node, now);
        continue;
      }
      if (node.status === 'planned') {
        node.status = 'waiting';
        node.updatedAt = now;
      }
    }
    restampWorkGraph(snapshot, originator);
    await persistNow(snapshot);
    emit(snapshot);
  });
  await schedulerTick({ graphId: params.graphId });
  return { graph: project(requireGraph(params.graphId)) };
}

export async function pauseWorkGraph(
  params: {
    graphId: string;
  },
  originator?: WorkOriginator,
): Promise<{ graph: WorkGraphProjection }> {
  return withMutation(async () => {
    const snapshot = requireGraph(params.graphId);
    snapshot.graph.status = 'paused';
    snapshot.graph.updatedAt = new Date().toISOString();
    pauseWorkGraphGoal(snapshot, snapshot.graph.updatedAt);
    restampWorkGraph(snapshot, originator);
    await persistNow(snapshot);
    emit(snapshot);
    return { graph: project(snapshot) };
  });
}

/** Reopen the plan around recorded work; activation remains the dispatch admission. */
export async function retryWorkGraph(
  params: WorkGraphRetryParams,
  originator?: WorkOriginator,
): Promise<{ graph: WorkGraphProjection }> {
  if (typeof params.reason !== 'string' || !params.reason.trim())
    throw new Error('workGraph.retry requires a nonempty reason');
  return withMutation(async () => {
    const snapshot = requireGraph(params.graphId);
    const status = snapshot.graph.status;
    if (status === 'planning') return { graph: project(snapshot) };
    if (status === 'archived') throw new Error('Cannot retry an archived work graph');
    if (status === 'active' || status === 'waiting')
      throw new Error('Pause the work graph before retrying its plan');
    const now = new Date().toISOString();
    const candidate: WorkGraphRecord = {
      ...snapshot,
      graph: {
        ...snapshot.graph,
        status: 'planning',
        updatedAt: now,
        retryHistory: [
          ...(snapshot.graph.retryHistory ?? []),
          {
            reason: params.reason.trim(),
            previousStatus: status,
            retriedAt: now,
          },
        ],
      },
    };
    restampWorkGraph(candidate, originator);
    await persistNow(candidate);
    graphs.set(params.graphId, candidate);
    emit(candidate);
    return { graph: project(candidate) };
  });
}

function terminalFamilyOutcome(
  runs: readonly Run[],
  familyId: string | undefined,
): 'success' | 'failure' | 'partial' | 'cancelled' | null {
  if (!familyId) return null;
  const familyRuns = runs.filter((run) => run.familyId === familyId || run.id === familyId);
  if (familyRuns.length === 0) return null;
  if (familyRuns.some(hasUnsettledRunExecution)) return null;
  // Match family observability: a completed successful attempt supersedes
  // earlier failed, cancelled or partially validated attempts in this family.
  if (familyRuns.some(isSuccessfulRun)) return 'success';
  // A closed result settles partial, not failed (ADR-065 Amendment 7).
  if (
    familyRuns.some(
      (run) =>
        run.resultDecisionReceipt?.action !== 'close-result' &&
        (run.status === 'failed' || run.metrics.outcome === 'failure'),
    )
  )
    return 'failure';
  if (familyRuns.some((run) => run.status === 'cancelled' || run.metrics.outcome === 'cancelled'))
    return 'cancelled';
  if (familyRuns.some((run) => !isSuccessfulRun(run))) return 'partial';
  return 'success';
}

function mergedEvidenceFromRuns(runs: readonly Run[]): { prNumber?: number } | null {
  // This used to cast Run to a shape carrying prState/mergedAt/mergeSha. Run
  // declared none of them and nothing wrote them, so the check was always false
  // and every `merged` edge stayed pending forever regardless of what shipped.
  // ci-watch now persists the merge observation onto the run; read the declared
  // fields so a lie in the type cannot hide a dead condition again.
  for (const run of runs) {
    if (run.prState === 'MERGED' || run.mergedAt) {
      return { prNumber: run.prNumber };
    }
  }
  return null;
}

function backlogProject(node: WorkNode): string | undefined {
  return node.backlogItemId ? getBacklogItemSnapshot(node.backlogItemId)?.project : undefined;
}

/**
 * The upstream family's PR: its newest run carrying a PR number and a head
 * branch. Only a pushed head can be a stack base: other slots and nodes reach it
 * through origin alone. A CLOSED observation of that PR on any family run wins
 * over an older run that never saw it, unless the PR merged.
 */
function publishedPrForNode(
  node: WorkNode,
  runs: readonly Run[],
): { run: Run & { prNumber: number; branch: string }; merged: boolean } | undefined {
  const familyId = node.currentFamilyId ?? node.latestRunId;
  if (!familyId) return undefined;
  const withPr = runs
    .filter(
      (run) => (run.familyId === familyId || run.id === familyId) && !!run.prNumber && !!run.branch,
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const latest = withPr[0];
  if (!latest?.prNumber || !latest.branch) return undefined;
  const samePr = withPr.filter((run) => run.prNumber === latest.prNumber);
  const merged = samePr.some((run) => run.prState === 'MERGED' || !!run.mergedAt);
  if (!merged && samePr.some((run) => run.prState === 'CLOSED')) return undefined;
  return { run: latest as Run & { prNumber: number; branch: string }, merged };
}

export type StackBase = Pick<
  RunStack,
  'upstreamNodeId' | 'upstreamRunId' | 'baseBranch' | 'upstreamPrNumber' | 'downstream'
>;

/**
 * The published PR a graph node's run stacks on, or null when the node has no
 * stack edge or its upstream already merged (the run then starts from the
 * default branch like any other). Throws rather than stack on unpublished work.
 */
export function stackBaseForNode(graphId: string, nodeId: string): StackBase | null {
  const snapshot = graphs.get(graphId);
  const node = snapshot?.nodes.find((candidate) => candidate.id === nodeId);
  const upstreamId = snapshot && node ? stackUpstreamId(snapshot, node) : undefined;
  if (!snapshot || !node || !upstreamId) return null;
  if ((node.upstreamBaseNodeIds?.length ?? 0) > 1) {
    throw new Error(
      `Work node ${nodeId} lists ${node.upstreamBaseNodeIds!.length} stack bases; a branch has one`,
    );
  }
  const upstream = snapshot.nodes.find((candidate) => candidate.id === upstreamId);
  if (!upstream) throw new Error(`Stack base node ${upstreamId} is not in work graph ${graphId}`);
  const published = publishedPrForNode(upstream, getAllRuns());
  if (!published) {
    throw new Error(
      `Stack base ${upstream.id} has no published PR; a stacked run starts only from a pushed branch`,
    );
  }
  if (published.merged) return null;
  const project = backlogProject(node);
  if (project && published.run.project !== project) {
    throw new Error(
      `Stack base ${upstream.id} ran in ${published.run.project}, not ${project}; a stack shares one repo`,
    );
  }
  const downstream = snapshot.nodes
    .filter((candidate) => stackUpstreamId(snapshot, candidate) === nodeId)
    .map((candidate) => {
      const title = candidate.backlogItemId
        ? getBacklogItemSnapshot(candidate.backlogItemId)?.title
        : undefined;
      return title ? `${title} (${candidate.id})` : candidate.id;
    });
  return {
    upstreamNodeId: upstream.id,
    upstreamRunId: published.run.id,
    baseBranch: published.run.branch,
    upstreamPrNumber: published.run.prNumber,
    ...(downstream.length ? { downstream } : {}),
  };
}

interface AttachmentContext {
  run: Run;
  snapshot: WorkGraphRecord;
  stack: RunStack;
  existing: boolean;
  family: Run[];
}

function attachmentContext(params: WorkGraphAttachRunParams): AttachmentContext {
  if (
    !params ||
    Object.keys(params).some(
      (key) => !['graphId', 'nodeId', 'runId', 'expectedHeadSha'].includes(key),
    ) ||
    ![params.graphId, params.nodeId, params.runId].every(
      (value) => typeof value === 'string' && value.length > 0,
    ) ||
    typeof params.expectedHeadSha !== 'string' ||
    !/^[a-f0-9]{40}$/.test(params.expectedHeadSha)
  )
    attachmentRefusal('INPUT_INVALID', 'Supply graph, node, run and a full child HEAD only.');
  const snapshot = requireGraph(params.graphId);
  const node = snapshot.nodes.find((candidate) => candidate.id === params.nodeId);
  const run = getRun(params.runId);
  if (!node || !run || !isBacklogNode(node))
    attachmentRefusal(
      'SUBJECT_MISSING',
      'Attachment requires an existing retained run and backlog node.',
    );
  assertNativeRunOwner(run);
  if (!run.backlogItemId || node.backlogItemId !== run.backlogItemId)
    attachmentRefusal('BACKLOG_MISMATCH', 'The retained run must belong to the node backlog item.');
  const backlog = getBacklogItemSnapshot(run.backlogItemId);
  if (
    !backlog ||
    backlog.project !== run.project ||
    (snapshot.graph.project && snapshot.graph.project !== run.project)
  )
    attachmentRefusal('PROJECT_MISMATCH', 'Run, node and graph must share the project.');
  if (
    (run.workGraphId && run.workGraphId !== params.graphId) ||
    (run.workNodeId && run.workNodeId !== params.nodeId)
  )
    attachmentRefusal('BINDING_CONFLICT', 'The run already belongs to another graph or node.');
  const upstreamId = stackUpstreamId(snapshot, node);
  const completionEdge = snapshot.edges.some(
    (edge) =>
      edge.toNodeId === node.id &&
      edge.fromNodeId === upstreamId &&
      edge.condition.kind === 'merged' &&
      edge.blocks === 'completion' &&
      edge.unlock.kind === 'rebase-onto',
  );
  if (!upstreamId || !completionEdge)
    attachmentRefusal(
      'DECLARATION_MISSING',
      'Declare published and merged completion/rebase edges from one upstream.',
    );
  const existing =
    run.workGraphId === params.graphId && run.workNodeId === params.nodeId && Boolean(run.stack);
  if (run.stack && (!existing || run.stack.upstreamNodeId !== upstreamId))
    attachmentRefusal('BINDING_CONFLICT', 'The existing stack conflicts with this declaration.');
  const family = getAllRuns().filter(
    (candidate) => candidate.id === run.id || candidate.familyId === run.familyId,
  );
  if (existing) return { run, snapshot, stack: run.stack!, existing, family };
  if (!['planning', 'paused'].includes(snapshot.graph.status))
    attachmentRefusal('GRAPH_SCHEDULING', 'Pause the graph before attaching retained work.');
  if (
    run.parentRunId ||
    !['dev', 'fix-bug'].includes(run.flowType) ||
    !['human-gating', 'blocked', 'paused', 'done'].includes(run.status)
  )
    attachmentRefusal(
      'RUN_ACTIVE',
      'Attachment requires a quiescent retained dev or fix-bug root.',
    );
  if (
    family.some(
      (candidate) =>
        candidate.prNumber ||
        candidate.prPublications?.length ||
        candidate.links?.some((link) => Boolean(parseGitHubPullUrl(link.url))),
    )
  )
    attachmentRefusal('ALREADY_PUBLISHED', 'Attachment requires unpublished work.');
  const attempts = getAllRuns()
    .filter((candidate) => candidate.backlogItemId === run.backlogItemId && !candidate.parentRunId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (
    attempts[0]?.id !== run.id ||
    (backlog.runId && backlog.runId !== run.id) ||
    getQueueSnapshot().some((item) => item.backlogItemId === run.backlogItemId) ||
    (node.currentRootRunId && node.currentRootRunId !== run.id)
  )
    attachmentRefusal('ATTEMPT_CHANGED', 'Another attempt or queue entry owns this backlog node.');
  if (
    family.some(
      (candidate) =>
        candidate.id !== run.id &&
        !['human-gating', 'blocked', 'paused', 'done', 'failed', 'cancelled'].includes(
          candidate.status,
        ),
    )
  )
    attachmentRefusal('RUN_ACTIVE', 'Another family attempt is queued or running.');
  if (family.some((candidate) => pendingBranchMaintenance(candidate)))
    attachmentRefusal(
      'MAINTENANCE_PENDING',
      'Finish the retained family maintenance operation first.',
    );
  const stack = stackBaseForNode(params.graphId, params.nodeId);
  if (!stack)
    attachmentRefusal(
      'UPSTREAM_UNAVAILABLE',
      'The declared upstream is not an open published run.',
    );
  return { run, snapshot, stack, existing, family };
}

/** Reads external source outside the graph lock; the Run store commits the only binding. */
export function attachWorkGraphRun(
  params: WorkGraphAttachRunParams,
  deps: AttachmentDependencies = attachmentDependencies,
): Promise<WorkGraphAttachRunResult> {
  if (!params?.runId) attachmentRefusal('INPUT_INVALID', 'A retained run ID is required.');
  return withRunTransition(params.runId, async () => {
    const selected = await withMutation(async () => structuredClone(attachmentContext(params)));
    if (!selected.existing) {
      const progress = await Promise.all(selected.family.map((run) => deps.progress(run)));
      if (progress.some((observation) => observation.kind !== 'idle'))
        attachmentRefusal(
          'PROGRESS_UNCONFIRMED',
          'The existing progress authority cannot confirm this family idle.',
        );
    }
    const source = await deps.source(
      selected.run,
      selected.stack,
      params.expectedHeadSha,
      selected.existing,
    );
    if (source.headSha !== params.expectedHeadSha || (!selected.existing && !source.upstreamSha))
      attachmentRefusal(
        'SOURCE_UNVERIFIED',
        'Source verification did not bind the expected child and upstream.',
      );
    return withMutation(async () => {
      const current = attachmentContext(params);
      if (!isDeepStrictEqual(current, selected))
        attachmentRefusal(
          'SUBJECT_CHANGED',
          'Graph or retained run changed during source verification.',
        );
      const stack = selected.existing
        ? selected.stack
        : {
            ...selected.stack,
            resolvedSha: source.upstreamSha,
            ...(source.upstreamPrUrl ? { upstreamPrUrl: source.upstreamPrUrl } : {}),
          };
      const run = selected.existing
        ? current.run
        : await commitRunGraphAttachment(
            params.runId,
            {
              workGraphId: params.graphId,
              workNodeId: params.nodeId,
              stack,
            },
            (latest) => {
              assertNativeRunOwner(latest);
              if (!isDeepStrictEqual(latest, selected.run))
                attachmentRefusal(
                  'SUBJECT_CHANGED',
                  'The retained run changed before its binding committed.',
                );
            },
          );
      // A failed graph write leaves the durable Run relationship authoritative.
      // The same request reprojects it after restart without another run or queue entry.
      const candidate = structuredClone(current.snapshot);
      const node = candidate.nodes.find((item) => item.id === params.nodeId)!;
      syncNodeFromBacklogQueueRuns(node, getAllRuns());
      await persistNow(candidate);
      graphs.set(params.graphId, candidate);
      emit(candidate);
      return {
        graph: project(candidate),
        run,
        publicationRefreshRequired: source.publicationRefreshRequired,
      };
    });
  });
}

type StackPrAction = (run: Run) => Promise<StackRetargetResult>;

let stackRetargeter: StackPrAction = retargetStackedPr;
let stackBranchUpdater: StackPrAction = updateStackedPrBranch;

export function setStackRetargeterForTests(
  fn: StackPrAction | null,
  updater: StackPrAction | null = null,
): void {
  stackRetargeter = fn ?? retargetStackedPr;
  stackBranchUpdater =
    updater ??
    (fn ? async () => ({ base: 'main', result: 'update-branch:test' }) : updateStackedPrBranch);
}

let upstreamPrObserver: (project: string, prNumber: number) => Promise<UpstreamPr> = readUpstreamPr;

export function setUpstreamObserverForTests(
  fn: ((project: string, prNumber: number) => Promise<UpstreamPr>) | null,
): void {
  upstreamPrObserver = fn ?? readUpstreamPr;
}

interface StackRetargetJob {
  kind:
    | 'retarget'
    | 'update-branch'
    | 'observe-upstream'
    | 'observe-edge-pr'
    | 'observe-stack-parent';
  graphId: string;
  nodeId: string;
  runId: string;
  key: string;
  project?: string;
  prNumber?: number;
  parentBranch?: string;
}

const stackRetargetsInFlight = new Set<string>();

function upstreamPrMerged(runs: readonly Run[], project: string, prNumber: number): boolean {
  return runs.some(
    (candidate) =>
      candidate.project === project &&
      candidate.prNumber === prNumber &&
      (candidate.prState === 'MERGED' || !!candidate.mergedAt),
  );
}

/**
 * Only ci-watch records a merge, and it stops once a run finishes. When an
 * operator ticks a graph, a stacked node whose recorded upstream PR has no merge
 * on record asks GitHub, so a merge after the upstream run ended is still seen.
 */
function stackObserveJob(
  snapshot: WorkGraphSnapshot,
  node: WorkNode,
  runs: readonly Run[],
): StackRetargetJob | null {
  const upstreamId = stackUpstreamId(snapshot, node);
  if (
    !snapshot.edges.some((edge) => edge.toNodeId === node.id && isStackRebaseEdge(edge, upstreamId))
  )
    return null;
  const run = node.latestRunId ? runs.find((r) => r.id === node.latestRunId) : undefined;
  const stack = run?.stack;
  if (!run || !stack || stack.upstreamNodeId !== upstreamId) return null;
  if (stack.upstreamMergedAt || upstreamPrMerged(runs, run.project, stack.upstreamPrNumber))
    return null;
  const key = `${snapshot.graph.id}:${node.id}:observe:${stack.upstreamPrNumber}`;
  if (stackRetargetsInFlight.has(key)) return null;
  return {
    kind: 'observe-upstream',
    graphId: snapshot.graph.id,
    nodeId: node.id,
    runId: run.id,
    project: run.project,
    prNumber: stack.upstreamPrNumber,
    key,
  };
}

function isStackRebaseEdge(edge: WorkEdge, upstreamId: string | undefined): boolean {
  return (
    !!upstreamId &&
    edge.fromNodeId === upstreamId &&
    edge.blocks === 'completion' &&
    edge.unlock.kind === 'rebase-onto' &&
    edge.condition.kind === 'merged'
  );
}

/**
 * The next GitHub step a stacked node owes, judged by the upstream PR its run
 * recorded rather than by the upstream node's current family or its edge status
 * (a replacement attempt can leave the `merged` edge pending while the recorded
 * PR merges). First the PR moves to the default branch, keyed by PR number so a
 * PR that publishes after the merge was first seen still moves; then the
 * default branch is merged into its head. A failed step is not owed again until
 * an operator-targeted tick retries it.
 */
function nextStackStep(
  snapshot: WorkGraphSnapshot,
  node: WorkNode,
  runs: readonly Run[],
  retryFailed: boolean,
): (StackRetargetJob & { run: Run }) | null {
  const upstreamId = stackUpstreamId(snapshot, node);
  if (
    !snapshot.edges.some((edge) => edge.toNodeId === node.id && isStackRebaseEdge(edge, upstreamId))
  )
    return null;
  const run = node.latestRunId ? runs.find((r) => r.id === node.latestRunId) : undefined;
  const stack = run?.stack;
  if (!run || !stack || stack.upstreamNodeId !== upstreamId) return null;
  if (!stack.upstreamMergedAt && !upstreamPrMerged(runs, run.project, stack.upstreamPrNumber))
    return null;
  const owed = (key: string) => {
    const recorded = snapshot.ledger.find((entry) => entry.key === key);
    return !recorded || (recorded.status === 'failed' && retryFailed);
  };
  const job = { graphId: snapshot.graph.id, nodeId: node.id, runId: run.id, run };
  const retargetKey = `${snapshot.graph.id}:${node.id}:rebase-onto:${run.id}:${run.prNumber ?? 'unpublished'}`;
  if (owed(retargetKey)) return { ...job, kind: 'retarget', key: retargetKey };
  const retargeted = snapshot.ledger.some(
    (entry) => entry.key === retargetKey && entry.status === 'completed',
  );
  const updateKey = `${retargetKey}:update-branch`;
  if (!run.prNumber || !retargeted || !owed(updateKey)) return null;
  return { ...job, kind: 'update-branch', key: updateKey };
}

/**
 * The step to start now, if any. update-branch also waits until nothing in the
 * run's family is active, so no warm worker holds a local branch that the
 * remote merge would leave behind.
 */
function stackRetargetJob(
  snapshot: WorkGraphSnapshot,
  node: WorkNode,
  runs: readonly Run[],
  retryFailed: boolean,
): StackRetargetJob | null {
  const step = nextStackStep(snapshot, node, runs, retryFailed);
  if (!step || stackRetargetsInFlight.has(step.key)) return null;
  if (step.kind === 'update-branch') {
    const familyActive = runs.some(
      (candidate) =>
        (candidate.familyId === step.run.familyId || candidate.id === step.run.familyId) &&
        !isTerminalRunStatus(candidate.status),
    );
    if (familyActive) return null;
  }
  const { run: _run, ...job } = step;
  return job;
}

/** Records a merge GitHub reports for the recorded upstream PR, as ci-watch would. */
async function observeUpstreamMerge(job: StackRetargetJob): Promise<void> {
  const run = getAllRuns().find((candidate) => candidate.id === job.runId);
  if (!run?.stack) return;
  const { upstreamPrNumber } = run.stack;
  let pr: UpstreamPr;
  try {
    pr = await upstreamPrObserver(run.project, upstreamPrNumber);
  } catch (err) {
    console.error(
      `[work-graph] reading upstream PR #${upstreamPrNumber} failed: ${errorMessage(err)}`,
    );
    return;
  }
  if (!pr.merged) {
    if (pr.headSha) {
      await reconcileStackedChildrenForParentPr({
        graphId: job.graphId,
        parentNodeId: run.stack.upstreamNodeId,
        project: run.project,
        prNumber: upstreamPrNumber,
        headBranch: pr.headRef,
        headSha: pr.headSha,
        merged: false,
      });
    }
    return;
  }
  const mergedAt = pr.mergedAt ?? new Date().toISOString();
  // On the stacked run itself: the upstream run may be archived and gone.
  const latest = getAllRuns().find((candidate) => candidate.id === run.id);
  if (latest?.stack) {
    await persistRunNow(
      updateRun(latest.id, { stack: { ...latest.stack, upstreamMergedAt: mergedAt } }),
      'stack upstream merge observed',
    );
  }
  for (const upstream of getAllRuns()) {
    if (upstream.project !== run.project || upstream.prNumber !== upstreamPrNumber) continue;
    await persistRunNow(
      updateRun(upstream.id, { prState: 'MERGED', mergedAt }),
      'stack upstream merge observed',
    );
  }
}

/** Observe an upstream PR for a non-stack `merged` edge so external merges unlock downstream overnight. */
async function observeEdgeUpstreamMerge(job: StackRetargetJob): Promise<void> {
  if (!job.project || !job.prNumber) return;
  let pr: UpstreamPr;
  try {
    pr = await upstreamPrObserver(job.project, job.prNumber);
  } catch (err) {
    console.error(
      `[work-graph] reading merged-edge PR #${job.prNumber} failed: ${errorMessage(err)}`,
    );
    return;
  }
  if (!pr.merged) return;
  const mergedAt = pr.mergedAt ?? new Date().toISOString();
  for (const upstream of getAllRuns()) {
    if (upstream.project !== job.project || upstream.prNumber !== job.prNumber) continue;
    await persistRunNow(
      updateRun(upstream.id, { prState: 'MERGED', mergedAt }),
      'work-graph upstream merge observed',
    );
  }
}

/**
 * Runs one retarget outside the graph mutation lock, so a slow GitHub call never
 * holds up other graphs, then records the outcome under the lock.
 */
async function runStackRetarget(job: StackRetargetJob): Promise<void> {
  if (stackRetargetsInFlight.has(job.key)) return;
  stackRetargetsInFlight.add(job.key);
  const startedAt = new Date().toISOString();
  try {
    if (job.kind === 'observe-upstream') {
      await observeUpstreamMerge(job);
      return;
    }
    if (job.kind === 'observe-edge-pr') {
      await observeEdgeUpstreamMerge(job);
      return;
    }
    if (job.kind === 'observe-stack-parent') {
      await observeAndReconcileStackedParentPr(job, upstreamPrObserver, stackRestackRuntime());
      return;
    }
    let outcome: {
      status: 'completed' | 'failed';
      result: string;
      base?: string;
      upstreamMergeSha?: string;
    };
    try {
      const run = getAllRuns().find((candidate) => candidate.id === job.runId);
      if (!run?.stack) return;
      const action = job.kind === 'retarget' ? stackRetargeter : stackBranchUpdater;
      const retarget = await action(run);
      outcome = {
        status: 'completed',
        result: retarget.result,
        base: retarget.base,
        upstreamMergeSha: retarget.upstreamMergeSha,
      };
    } catch (err) {
      outcome = { status: 'failed', result: errorMessage(err) };
      console.error(`[work-graph] stack retarget ${job.key} failed: ${outcome.result}`);
    }
    await withMutation(async () => {
      const snapshot = graphs.get(job.graphId);
      const node = snapshot?.nodes.find((candidate) => candidate.id === job.nodeId);
      if (!snapshot || !node) return;
      const run = getAllRuns().find((candidate) => candidate.id === job.runId);
      if (
        outcome.base &&
        run?.stack &&
        (run.stack.retargetedTo !== outcome.base ||
          (outcome.upstreamMergeSha && run.stack.upstreamMergeSha !== outcome.upstreamMergeSha))
      ) {
        await persistRunNow(
          updateRun(run.id, {
            stack: {
              ...run.stack,
              retargetedTo: outcome.base,
              ...(outcome.upstreamMergeSha ? { upstreamMergeSha: outcome.upstreamMergeSha } : {}),
            },
          }),
          'stack retarget',
        );
      }
      snapshot.ledger = snapshot.ledger.filter((entry) => entry.key !== job.key);
      snapshot.ledger.push({
        key: job.key,
        graphId: snapshot.graph.id,
        nodeId: node.id,
        actionKind: 'rebase-onto',
        readinessVersion: readinessVersion(snapshot, node, ['rebase-onto']),
        status: outcome.status,
        startedAt,
        completedAt: new Date().toISOString(),
        result: outcome.result,
      });
      await persistNow(snapshot);
      emit(snapshot);
    });
  } finally {
    stackRetargetsInFlight.delete(job.key);
  }
}

const OPERATOR_CANCEL_WAIT_DETAIL =
  'Run cancelled by operator; replay it or mark the backlog item ready to retry';

function isOperatorCancelledRun(run: Run | undefined): boolean {
  return run?.status === 'cancelled' && !run.redirectedToRunId;
}

function nodeHasOperatorCancelledRun(node: WorkNode, runs: readonly Run[]): boolean {
  if (!node.latestRunId) return false;
  return isOperatorCancelledRun(runs.find((run) => run.id === node.latestRunId));
}

/**
 * Returns true when the node was reclaimed — reset to `ready` because the run it
 * pointed at is gone. The caller needs to know: a reclaimed node reads `ready`
 * without any work having started, which is not the same thing as a node whose
 * dependency regressed mid-flight.
 */
/**
 * The waiting reason for a run queued behind a scoped resource claim, if any.
 *
 * One derivation, used by both reconciliation passes. A terminal run's wait is
 * over whatever the last posture transition recorded, so it never produces a
 * reason: a finished node must not read as blocked.
 */
function resourceWaitReason(run: Run | undefined): WaitingReason | undefined {
  if (!run || isTerminalRunStatus(run.status)) return undefined;
  // ONE precedence, applied here so both reconciliation passes cannot disagree.
  // A gate and an operator cancellation each need a person and each outrank a
  // queue place; reporting `waiting` over either would hide the thing somebody
  // actually has to answer. Reading them in different orders in the two passes
  // made a node flip between `gated` and `waiting` on alternating ticks.
  if (run.status === 'blocked' || run.status === 'human-gating') return undefined;
  if (isOperatorCancelledRun(run)) return undefined;
  const wait = run.resourcePosture?.resourceWait;
  if (!wait) return undefined;
  // A GRANTED wait is still a wait, and it is the one worth reading twice: the
  // claim is held for this run with no provider behind it, so a node that stays
  // here is a device nothing is using and nothing else can take. Reporting only
  // the queued half left exactly that node looking like ordinary work.
  return {
    kind: 'resource',
    detail:
      wait.phase === 'granted'
        ? `${wait.capabilityId} was granted '${wait.claimId}' and is waiting for its provider to start`
        : `${wait.capabilityId} is queued behind '${wait.claimId}' held by ${wait.blockingOwner.runId} (position ${wait.position})`,
  };
}

function syncNodeFromBacklogQueueRuns(node: WorkNode, runs: readonly Run[]): boolean {
  if (!isBacklogNode(node)) return false;
  const backlog = node.backlogItemId ? getBacklogItemSnapshot(node.backlogItemId) : null;
  // Cancellation is an operator stop, not an automatic retry. Keep an
  // operator-cancelled run authoritative until the item is explicitly reopened.
  // Redirected cancellations are handoffs, so the successor remains authoritative.
  const nodeRuns = runs
    .filter((run) => run.workGraphId === node.graphId && run.workNodeId === node.id)
    .sort(
      (a, b) =>
        b.createdAt.localeCompare(a.createdAt) ||
        Number(isTerminalRunStatus(a.status)) - Number(isTerminalRunStatus(b.status)) ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        b.id.localeCompare(a.id),
    );
  const latestAttempt = nodeRuns[0];
  const latestAttemptWasReopened =
    latestAttempt?.status === 'cancelled' &&
    (latestAttempt.redirectedToRunId || backlog?.status === 'ready');
  // Reopening the latest cancelled attempt must not expose an older failed run
  // as authoritative. The next attempt starts from a clean node projection.
  const linkedRuns = latestAttemptWasReopened
    ? []
    : nodeRuns.filter((run) => !(run.status === 'cancelled' && run.redirectedToRunId));
  const latestRun = linkedRuns[0];
  const queued = getQueueSnapshot().find(
    (item) => item.workGraphId === node.graphId && item.workNodeId === node.id,
  );
  if (latestRun) {
    node.latestRunId = latestRun.id;
    node.currentFamilyId = latestRun.familyId;
    if (!latestRun.parentRunId) node.currentRootRunId = latestRun.id;
    // Re-derived from the run on every sync rather than accumulated. A resource
    // wait that has been served must not linger on the node, and no other
    // branch below clears `waitingOn`, so it is dropped here first and only put
    // back while the run really is queued behind a claim.
    node.waitingOn = node.waitingOn.filter((reason) => reason.kind !== 'resource');
    const resourceWait = resourceWaitReason(latestRun);
    if (isOperatorCancelledRun(latestRun)) {
      node.status = 'needs-attention';
      node.waitingOn = [
        {
          kind: 'policy',
          detail: OPERATOR_CANCEL_WAIT_DETAIL,
        },
      ];
    } else if (latestRun.status === 'blocked' || latestRun.status === 'human-gating')
      node.status = 'gated';
    else if (latestRun.status === 'done') {
      node.status = isSuccessfulRun(latestRun)
        ? 'succeeded'
        : latestRun.metrics.outcome === 'failure'
          ? 'failed'
          : 'needs-attention';
      if (!isSuccessfulRun(latestRun))
        node.waitingOn = [
          {
            kind: 'policy',
            detail:
              latestRun.resultDecisionReceipt?.action === 'close-result'
                ? 'The result was closed without being accepted; validation remains unresolved.'
                : `Execution closed with ${latestRun.metrics.outcome}; validation remains unresolved.`,
          },
        ];
    } else if (latestRun.status === 'failed') node.status = 'failed';
    else if (resourceWait) {
      // The run holds a durable place in a scoped claim's queue. Reported as
      // `waiting` with a non-empty reason on purpose: an empty `waitingOn` is
      // the stuck shape the reclaim below resets to `ready`, and this node is
      // not stuck — it is in line.
      node.status = 'waiting';
      node.waitingOn = [resourceWait];
    } else node.status = 'running';
    node.updatedAt = new Date().toISOString();
    return false;
  }
  if (queued) {
    if (backlog?.status === 'ready') {
      removeQueueItemInternal(queued.id, 'graph-sync-purge-stale-queue');
    } else {
      node.status = 'queued';
      node.updatedAt = new Date().toISOString();
      return false;
    }
  }
  if (
    backlog?.status === 'ready' &&
    !latestRun &&
    !queued &&
    // A node only legitimately reads `running` or `gated` while it has an active
    // linked run (handled above with an early return). Reaching here means the run
    // is gone (deleted/missing, or explicitly reopened after cancellation), so a
    // lingering `running` or `gated` is orphaned and must reset to `ready`
    // alongside the other stuck states —
    // otherwise the node stays permanently un-dispatchable. `gated` matters
    // particularly because the scheduler tick skips nodes already in that state,
    // so nothing else would ever re-evaluate it.
    //
    // Stuck shape after fail + run delete: `waiting` with empty waitingOn and a
    // completed enqueue ledger. Only reclaim that shape — legitimate upstream
    // blocks keep non-empty waitingOn and must not thrash ready every tick.
    // Stale-enqueue retry also accepts `waiting` so unlock can re-queue once
    // waitingOn is empty after computeWaiting.
    (node.status === 'failed' ||
      node.status === 'needs-attention' ||
      node.status === 'queued' ||
      node.status === 'running' ||
      node.status === 'gated' ||
      (node.status === 'waiting' && node.waitingOn.length === 0) ||
      // `succeeded` belongs here, but only when the node HELD a run that has
      // since gone. Deleting a run leaves its node succeeded and nothing else
      // reconsiders it, so reopening the backlog item and dispatching did
      // nothing but report that the node had succeeded. A node marked succeeded
      // without ever having a run — set manually, or driven by a reference
      // condition — has no run to lose and must not be reset.
      (node.status === 'succeeded' && !!node.latestRunId))
  ) {
    node.status = 'ready';
    delete node.latestRunId;
    // These point at the same departed run; leaving them makes the node claim a
    // family that no longer exists.
    delete node.currentFamilyId;
    delete node.currentRootRunId;
    node.updatedAt = new Date().toISOString();
    return true;
  }
  return false;
}

function evaluatePublishedEdge(
  edge: WorkEdge,
  from: WorkNode,
  runs: readonly Run[],
  now: string,
): void {
  const published = publishedPrForNode(from, runs);
  if (published) {
    const headSha =
      edge.evidence?.prNumber === published.run.prNumber ? edge.evidence.headSha : undefined;
    edge.status = 'satisfied';
    edge.evidence = {
      prNumber: published.run.prNumber,
      headBranch: published.run.branch,
      ...(headSha ? { headSha } : {}),
      observedAt: now,
    };
  } else {
    edge.status = 'pending';
    delete edge.evidence;
  }
}

function evaluateEdge(
  edge: WorkEdge,
  snapshot: WorkGraphSnapshot,
  runs: readonly Run[],
  now: string,
): void {
  const from = snapshot.nodes.find((node) => node.id === edge.fromNodeId);
  if (!from) {
    edge.status = 'failed';
    edge.lastEvaluatedAt = now;
    return;
  }
  if (edge.condition.kind === 'manual') {
    const gateId = edge.condition.gateId;
    const resolution = [...snapshot.gates]
      .reverse()
      .find(
        (gate) =>
          gate.gateId === gateId &&
          (!gate.graphId || gate.graphId === snapshot.graph.id) &&
          (gate.edgeId ?? edge.id) === edge.id,
      );
    if (resolution?.decision === 'approved' || resolution?.decision === 'waived') {
      edge.status = resolution.decision === 'waived' ? 'waived' : 'satisfied';
      edge.evidence = { manualResolution: resolution, observedAt: resolution.resolvedAt };
    } else if (resolution?.decision === 'rejected') {
      edge.status = 'failed';
      edge.evidence = { manualResolution: resolution, observedAt: resolution.resolvedAt };
    } else {
      edge.status = 'pending';
      delete edge.evidence;
    }
  } else if (edge.condition.kind === 'reference-status') {
    const referenceStatus = from.reference?.status ?? 'unknown';
    const expected = edge.condition.status ?? 'satisfied';
    if (
      referenceStatus === expected ||
      (expected === 'satisfied' && referenceStatus === 'waived')
    ) {
      edge.status = referenceStatus === 'waived' ? 'waived' : 'satisfied';
      edge.evidence = {
        referenceStatus,
        referenceRef: from.reference?.ref,
        observedAt: from.reference?.updatedAt ?? now,
      };
    } else if ((referenceStatus === 'failed' || referenceStatus === 'blocked') && edge.required) {
      edge.status = 'failed';
      edge.evidence = {
        referenceStatus,
        referenceRef: from.reference?.ref,
        observedAt: from.reference?.updatedAt ?? now,
      };
    } else {
      edge.status = 'pending';
      delete edge.evidence;
    }
  } else if (edge.condition.kind === 'family-done') {
    const outcome = isSessionNode(from)
      ? sessionNodeOutcome(from)
      : terminalFamilyOutcome(runs, from.currentFamilyId);
    if (
      outcome &&
      (edge.condition.outcome === 'terminal' ||
        (!edge.condition.outcome && outcome === 'success') ||
        edge.condition.outcome === outcome)
    ) {
      edge.status = 'satisfied';
      edge.evidence = { observedAt: now };
    } else if (outcome && outcome !== 'success' && edge.required) {
      edge.status = 'failed';
      edge.evidence = { observedAt: now };
    } else {
      edge.status = 'pending';
      delete edge.evidence;
    }
  } else if (isStackUnlockCondition(edge.condition)) {
    evaluatePublishedEdge(edge, from, runs, now);
  } else if (edge.condition.kind === 'merged') {
    const upstreamRuns = runs.filter(
      (run) => run.familyId === from.currentFamilyId || run.id === from.currentFamilyId,
    );
    const evidence = mergedEvidenceFromRuns(upstreamRuns);
    if (evidence) {
      edge.status = 'satisfied';
      edge.evidence = { ...evidence, observedAt: now };
    } else {
      edge.status = 'pending';
      delete edge.evidence;
    }
  }
  edge.lastEvaluatedAt = now;
}

function readinessVersion(snapshot: WorkGraphSnapshot, node: WorkNode, actions: string[]): string {
  const satisfiedEdges = snapshot.edges
    .filter(
      (edge) =>
        edge.toNodeId === node.id &&
        edge.required &&
        (edge.status === 'satisfied' || edge.status === 'waived'),
    )
    .map((edge) => edge.id)
    .sort();
  return createHash('sha256')
    .update(
      JSON.stringify({
        graphId: snapshot.graph.id,
        nodeId: node.id,
        edges: satisfiedEdges,
        actions,
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

function computeWaiting(node: WorkNode, inbound: readonly WorkEdge[]): void {
  node.waitingOn = inbound
    .filter((edge) => edge.required && edge.status !== 'satisfied' && edge.status !== 'waived')
    .map((edge) => ({
      kind: edge.condition.kind === 'manual' ? 'manual-gate' : 'upstream',
      edgeId: edge.id,
      upstreamNodeId: edge.fromNodeId,
      detail:
        edge.condition.kind === 'manual'
          ? `Waiting on manual gate ${edge.condition.gateId}`
          : edge.condition.kind === 'reference-status'
            ? `Waiting on external reference ${edge.fromNodeId}`
            : `Waiting on upstream node ${edge.fromNodeId}`,
    }));
}

function blocksStart(edge: WorkEdge): boolean {
  return edge.blocks !== 'completion';
}

function startEdges(inbound: readonly WorkEdge[]): WorkEdge[] {
  return inbound.filter(blocksStart);
}

function failedRequiredEdges(inbound: readonly WorkEdge[]): WorkEdge[] {
  return inbound.filter((edge) => edge.required && edge.status === 'failed');
}

function satisfiedCompletionRebaseEdges(inbound: readonly WorkEdge[]): WorkEdge[] {
  return inbound.filter(
    (edge) =>
      edge.blocks === 'completion' &&
      edge.unlock.kind === 'rebase-onto' &&
      edge.status === 'satisfied',
  );
}

function canRequireCompletionUnlock(node: WorkNode): boolean {
  return ['ready', 'queued', 'running', 'gated', 'succeeded'].includes(node.status);
}

function unlockActionKind(inbound: readonly WorkEdge[]): WorkGraphActionLedgerEntry['actionKind'] {
  if (inbound.some((edge) => edge.unlock.kind === 'mark-ready')) return 'mark-ready';
  if (inbound.some((edge) => edge.unlock.kind === 'rebase-onto')) return 'rebase-onto';
  return 'enqueue';
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function recordNodeUnlockFailure(
  snapshot: WorkGraphSnapshot,
  node: WorkNode,
  inbound: readonly WorkEdge[],
  now: string,
  message: string,
): void {
  const actions = inbound.map((edge) => edge.unlock.kind).sort();
  const version = readinessVersion(snapshot, node, actions);
  const actionKind = unlockActionKind(inbound);
  const existingStarted = snapshot.ledger.find(
    (entry) =>
      entry.graphId === snapshot.graph.id &&
      entry.nodeId === node.id &&
      entry.actionKind === actionKind &&
      entry.readinessVersion === version &&
      entry.status === 'started',
  );
  if (existingStarted) {
    existingStarted.status = 'failed';
    existingStarted.completedAt = now;
    existingStarted.result = message;
  } else {
    const key = `${snapshot.graph.id}:${node.id}:${actionKind}:failed:${version}`;
    if (!snapshot.ledger.some((entry) => entry.key === key)) {
      snapshot.ledger.push({
        key,
        graphId: snapshot.graph.id,
        nodeId: node.id,
        actionKind,
        readinessVersion: version,
        status: 'failed',
        startedAt: now,
        completedAt: now,
        result: message,
      });
    }
  }
  node.status = 'needs-attention';
  node.waitingOn = [{ kind: 'policy', detail: `Unlock failed: ${message}` }];
  node.updatedAt = now;
  snapshot.graph.status = 'needs-attention';
}

function backfillSchedulerAuthorization(snapshot: WorkGraphSnapshot, node: WorkNode): void {
  if (node.schedulerAuthorizedAt) return;
  const completedEntry = snapshot.ledger.find(
    (entry) =>
      entry.nodeId === node.id &&
      entry.status === 'completed' &&
      (entry.actionKind === 'enqueue' || entry.actionKind === 'mark-ready'),
  );
  if (completedEntry) {
    node.schedulerAuthorizedAt = completedEntry.completedAt ?? completedEntry.startedAt;
  }
}

async function executeNodeUnlock(
  snapshot: WorkGraphRecord,
  node: WorkNode,
  inbound: readonly WorkEdge[],
  now: string,
  options: { forceEnqueue?: boolean } = {},
): Promise<void> {
  if (!isBacklogNode(node) || !node.backlogItemId) {
    node.status = 'waiting';
    node.waitingOn = [{ kind: 'policy', detail: 'Reference nodes are not dispatchable' }];
    node.updatedAt = now;
    return;
  }
  const actions = inbound.map((edge) => edge.unlock.kind).sort();
  const version = readinessVersion(snapshot, node, actions);
  const actionKind = unlockActionKind(inbound);
  const actionKey = `${snapshot.graph.id}:${node.id}:${actionKind}:${version}`;
  const backlogItem = getBacklogItemSnapshot(node.backlogItemId);
  let existingQueue = getQueueSnapshot().find(
    (item) => item.workGraphId === snapshot.graph.id && item.workNodeId === node.id,
  );
  // This runs only after reconciliation made the node ready. At that point
  // terminal attempts are historical; active runs still own the node.
  const existingRun = getAllRuns().find(
    (run) =>
      run.workGraphId === snapshot.graph.id &&
      run.workNodeId === node.id &&
      !isTerminalRunStatus(run.status),
  );
  if (
    existingQueue?.status === 'queued' &&
    !existingRun &&
    backlogItem?.status === 'ready' &&
    node.status === 'ready'
  ) {
    removeQueueItemInternal(existingQueue.id, 'graph-retry-purge-stale-queue');
    existingQueue = undefined;
  }
  const completedEntry = snapshot.ledger.find(
    (entry) => entry.key === actionKey && entry.status === 'completed',
  );
  if (completedEntry) {
    backfillSchedulerAuthorization(snapshot, node);
    // `waiting` with no queue/run is the post-delete stuck shape before reclaim
    // (or if reclaim missed a tick). Same retry as ready: clear the ledger key
    // and re-enqueue.
    const retryableStaleEnqueue =
      actionKind === 'enqueue' &&
      !existingQueue &&
      !existingRun &&
      backlogItem?.status === 'ready' &&
      (node.status === 'ready' || node.status === 'waiting');
    if (!retryableStaleEnqueue) return;
    snapshot.ledger = snapshot.ledger.filter((entry) => entry.key !== actionKey);
  }
  if (actionKind === 'enqueue' && backlogItem?.autoDispatch === false && !options.forceEnqueue) {
    // Declining is correct, but it must be visible: clearing `waitingOn` here left
    // the node reading `ready` with nothing pending and no ledger entry, so a graph
    // that could never dispatch looked healthy. State the reason and both escapes.
    node.status = 'ready';
    node.waitingOn = [
      {
        kind: 'policy',
        detail:
          `Backlog item ${backlogItem.sourceRef ?? backlogItem.id} has autoDispatch disabled, ` +
          'so the graph will not enqueue it. Enable autoDispatch on the item, or force a ' +
          'scheduler tick with forceEnqueue.',
      },
    ];
    node.updatedAt = now;
    return;
  }
  if (inbound.some((edge) => edge.unlock.kind === 'rebase-onto')) {
    node.status = 'needs-attention';
    node.waitingOn = [
      {
        kind: 'policy',
        detail: 'rebase-onto unlock requires ci-watch helper integration before execution',
      },
    ];
    snapshot.graph.status = 'needs-attention';
    const existing = snapshot.ledger.find((entry) => entry.key === actionKey);
    if (existing) {
      existing.status = 'failed';
      existing.completedAt = existing.completedAt ?? now;
      existing.result = 'helper-not-wired';
    } else {
      snapshot.ledger.push({
        key: actionKey,
        graphId: snapshot.graph.id,
        nodeId: node.id,
        actionKind: 'rebase-onto',
        readinessVersion: version,
        status: 'failed',
        startedAt: now,
        completedAt: now,
        result: 'helper-not-wired',
      });
    }
    return;
  }
  if (existingQueue || existingRun) {
    node.schedulerAuthorizedAt = node.schedulerAuthorizedAt ?? now;
    snapshot.ledger.push({
      key: actionKey,
      graphId: snapshot.graph.id,
      nodeId: node.id,
      actionKind,
      readinessVersion: version,
      status: 'completed',
      startedAt: now,
      completedAt: now,
      result: existingRun ? `run:${existingRun.id}` : `queue:${existingQueue?.id}`,
    });
    return;
  }
  if (inbound.some((edge) => edge.unlock.kind === 'mark-ready')) {
    await markBacklogItemReady({ itemId: node.backlogItemId });
    node.status = 'ready';
    node.schedulerAuthorizedAt = node.schedulerAuthorizedAt ?? now;
    snapshot.ledger.push({
      key: actionKey,
      graphId: snapshot.graph.id,
      nodeId: node.id,
      actionKind: 'mark-ready',
      readinessVersion: version,
      status: 'completed',
      startedAt: now,
      completedAt: now,
      result: 'ready',
    });
    return;
  }
  snapshot.ledger.push({
    key: actionKey,
    graphId: snapshot.graph.id,
    nodeId: node.id,
    actionKind: 'enqueue',
    readinessVersion: version,
    status: 'started',
    startedAt: now,
  });
  const result = await enqueueBacklogItem(
    { itemId: node.backlogItemId },
    {
      workGraphId: snapshot.graph.id,
      workNodeId: node.id,
      dispatchOriginator: requireWorkGraphOriginator(snapshot),
    },
  );
  await persistQueueNow();
  node.status = 'queued';
  const entry = snapshot.ledger.find((candidate) => candidate.key === actionKey);
  if (entry) {
    const completedAt = new Date().toISOString();
    entry.status = 'completed';
    entry.completedAt = completedAt;
    entry.result = `queue:${result.queueItem.id}`;
    node.schedulerAuthorizedAt = node.schedulerAuthorizedAt ?? completedAt;
  }
}

function acquireLease(snapshot: WorkGraphSnapshot, owner: string, nowMs: number): boolean {
  const leaseUntil = Date.parse(snapshot.graph.scheduler.leaseUntil ?? '');
  if (
    snapshot.graph.scheduler.leaseOwner &&
    Number.isFinite(leaseUntil) &&
    leaseUntil > nowMs &&
    snapshot.graph.scheduler.leaseOwner !== owner
  ) {
    return false;
  }
  snapshot.graph.scheduler.leaseOwner = owner;
  snapshot.graph.scheduler.leaseUntil = new Date(nowMs + LEASE_MS).toISOString();
  snapshot.graph.scheduler.lastTickAt = new Date(nowMs).toISOString();
  return true;
}

export async function schedulerTick(
  params: {
    graphId?: string;
    forceEnqueue?: boolean;
    operator?: boolean;
    observeExternal?: boolean;
  } = {},
): Promise<{ ok: true; graphs: WorkGraphProjection[] }> {
  // Only an operator's tick (the workGraph.schedulerTick RPC) retries failed
  // stack steps. Both operator ticks and periodic background ticks
  // (`observeExternal: true`) observe external GitHub merges overnight.
  const operatorTargeted = params.operator === true;
  const observeExternal = operatorTargeted || params.observeExternal === true;
  let retargets: StackRetargetJob[] = [];
  const result = await schedulerTickLocked(params, retargets, operatorTargeted, observeExternal);
  if (retargets.length === 0) return result;
  // Nothing else ticks a quiet graph, so each step's follow-on (a retarget after
  // an observed merge, update-branch after a retarget) runs in this same call.
  for (let pass = 0; retargets.length > 0 && pass < 3; pass += 1) {
    const graphIds = [...new Set(retargets.map((job) => job.graphId))];
    await Promise.all(retargets.map(runStackRetarget));
    retargets = [];
    // Follow-on passes neither retry what just failed nor ask GitHub again.
    for (const graphId of graphIds) {
      await schedulerTickLocked(
        { graphId, forceEnqueue: params.forceEnqueue },
        retargets,
        false,
        false,
      );
    }
  }
  return {
    ok: true,
    graphs: result.graphs.map((projection) => project(requireGraph(projection.graph.id))),
  };
}

function observePendingMergedEdges(
  snapshot: WorkGraphRecord,
  runs: readonly Run[],
  retargets: StackRetargetJob[],
  observeExternal: boolean,
): void {
  if (!observeExternal) return;
  for (const edge of snapshot.edges) {
    if (edge.condition.kind !== 'merged' || edge.status !== 'pending') continue;
    const to = snapshot.nodes.find((candidate) => candidate.id === edge.toNodeId);
    // Stacked completion/rebase merged edges are already observed by `stackObserveJob`.
    if (to && isStackRebaseEdge(edge, stackUpstreamId(snapshot, to))) continue;
    const from = snapshot.nodes.find((candidate) => candidate.id === edge.fromNodeId);
    if (!from) continue;
    const published = publishedPrForNode(from, runs);
    if (!published || published.merged) continue;
    const key = `${snapshot.graph.id}:${edge.id}:observe-pr:${published.run.prNumber}`;
    if (stackRetargetsInFlight.has(key) || retargets.some((candidate) => candidate.key === key)) {
      continue;
    }
    retargets.push({
      kind: 'observe-edge-pr',
      graphId: snapshot.graph.id,
      nodeId: from.id,
      runId: published.run.id,
      project: published.run.project,
      prNumber: published.run.prNumber,
      key,
    });
  }
}

function observeStackedParents(
  snapshot: WorkGraphRecord,
  runs: readonly Run[],
  retargets: StackRetargetJob[],
  observeExternal: boolean,
): void {
  appendStackedParentObserveJobs(
    snapshot,
    runs,
    publishedPrForNode,
    stackRetargetsInFlight,
    retargets,
    (job) => retargets.push(job),
    observeExternal,
  );
}

function schedulerTickLocked(
  params: { graphId?: string; forceEnqueue?: boolean },
  retargets: StackRetargetJob[],
  operatorTargeted: boolean,
  observeExternal: boolean,
): Promise<{ ok: true; graphs: WorkGraphProjection[] }> {
  return withMutation(async () => {
    const owner = `gateway-${process.pid}`;
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const unlockOptions = { forceEnqueue: params.forceEnqueue === true };
    const targets = [...graphs.values()].filter((snapshot) => {
      // A targeted tick is an operator asking about one specific graph, so it
      // recomputes whatever state that graph is in. The background sweep still
      // skips the rest: `needs-attention` means a human has to look, and a graph
      // that reached it could otherwise never be reprocessed — not even once the
      // condition that flagged it cleared — leaving no way back except activate.
      if (params.graphId) return snapshot.graph.id === params.graphId;
      return isSchedulerAuthoritativeGraph(snapshot.graph.status);
    });
    const updated: WorkGraphProjection[] = [];
    for (const snapshot of targets) {
      // A targeted tick observes stopped plans without activating or dispatching them.
      if (['planning', 'paused', 'archived'].includes(snapshot.graph.status)) {
        updated.push(project(snapshot));
        continue;
      }
      if (!acquireLease(snapshot, owner, nowMs)) continue;
      const runs = getAllRuns();
      const reclaimed = new Set<string>();
      for (const node of snapshot.nodes) {
        if (syncSessionNode(node, (id) => runs.find((run) => run.id === id), now)) continue;
        if (syncNodeFromBacklogQueueRuns(node, runs)) reclaimed.add(node.id);
      }
      refreshGoalUsage(snapshot, runs, getQueueSnapshot(), nowMs);
      for (const edge of snapshot.edges) evaluateEdge(edge, snapshot, runs, now);
      observePendingMergedEdges(snapshot, runs, retargets, observeExternal);
      const isolatedSkips = computeIsolatedDownstreamSkips(snapshot);
      let runnable = 0;
      let graphNeedsAttention = false;
      for (const node of snapshot.nodes) {
        // Persisted v1 snapshots predate schedulerAuthorizedAt. Their completed
        // action ledger is the durable proof that the scheduler admitted the
        // node, so restore that proof before deciding whether a completed run
        // is historical work imported during reconciliation.
        if (isSessionNode(node)) continue;
        backfillSchedulerAuthorization(snapshot, node);
        const latestRun = node.latestRunId
          ? runs.find((candidate) => candidate.id === node.latestRunId)
          : undefined;
        // A stacked node's open PR is kept off a merged base whatever state the
        // node is in (failed, held after an operator cancel, waiting on a
        // resource): nextStackStep checks the run, its stack and the merge.
        const stackUpstream = stackUpstreamId(snapshot, node);
        if (stackUpstream) {
          const job =
            stackRetargetJob(snapshot, node, runs, operatorTargeted) ??
            (observeExternal ? stackObserveJob(snapshot, node, runs) : null);
          if (job) retargets.push(job);
        }
        if (isOperatorCancelledRun(latestRun)) {
          node.status = 'needs-attention';
          node.waitingOn = [
            {
              kind: 'policy',
              detail: OPERATOR_CANCEL_WAIT_DETAIL,
            },
          ];
          node.updatedAt = now;
          continue;
        }
        const skipInfo = isolatedSkips.get(node.id);
        if (skipInfo && !['running', 'gated', 'succeeded'].includes(node.status)) {
          if (node.status === 'queued' && node.backlogItemId) {
            await cancelGraphQueuedItem({
              workGraphId: snapshot.graph.id,
              workNodeId: node.id,
              reason: `Skipped because upstream node ${skipInfo.rootFailedNodeId} failed (policy: ${skipInfo.policy})`,
            }).catch(() => undefined);
          }
          node.status = 'skipped';
          node.waitingOn = [
            {
              kind: 'upstream',
              edgeId: skipInfo.edgeId,
              upstreamNodeId: skipInfo.rootFailedNodeId,
              detail: `Skipped because upstream node ${skipInfo.rootFailedNodeId} failed (policy: ${skipInfo.policy})`,
            },
          ];
          node.updatedAt = now;
          continue;
        }
        const inbound = snapshot.edges.filter((edge) => edge.toNodeId === node.id);
        const startInbound = startEdges(inbound);
        const failedRequired = failedRequiredEdges(inbound);
        if (failedRequired.length > 0) {
          node.status = 'needs-attention';
          node.waitingOn = failedRequired.map((edge) => ({
            kind: edge.condition.kind === 'manual' ? 'manual-gate' : 'upstream',
            edgeId: edge.id,
            upstreamNodeId: edge.fromNodeId,
            detail: `Required upstream edge ${edge.id} failed`,
          }));
          node.updatedAt = now;
          snapshot.graph.status = 'needs-attention';
          graphNeedsAttention = true;
          continue;
        }
        // Below a failed required upstream, above the edge pass. `computeWaiting`
        // rewrites `waitingOn` from inbound edges alone, so without this the
        // resource reason is erased on the same tick that wrote it and the node
        // reads as an ordinary running node that never gets dispatched.
        const resourceWait = resourceWaitReason(latestRun);
        if (resourceWait) {
          node.status = 'waiting';
          node.waitingOn = [resourceWait];
          node.updatedAt = now;
          continue;
        }
        // A `merged` rebase edge from the node this one stacks on retargets its
        // PR and does not hold the node; every other rebase edge keeps the
        // operator path.
        const completionRebaseInbound = satisfiedCompletionRebaseEdges(inbound).filter(
          (edge) => !isStackRebaseEdge(edge, stackUpstream),
        );
        if (completionRebaseInbound.length > 0 && canRequireCompletionUnlock(node)) {
          try {
            await executeNodeUnlock(snapshot, node, completionRebaseInbound, now, unlockOptions);
          } catch (err) {
            recordNodeUnlockFailure(
              snapshot,
              node,
              completionRebaseInbound,
              now,
              errorMessage(err),
            );
          }
          if (node.status === 'needs-attention') graphNeedsAttention = true;
          continue;
        }
        if (isReferenceNode(node)) {
          computeWaiting(node, startInbound);
          if (node.waitingOn.length > 0) {
            node.status = 'waiting';
            node.updatedAt = now;
          } else {
            syncReferenceNode(node, now);
          }
          continue;
        }
        const hasCompletedRun =
          node.status === 'succeeded' &&
          node.latestRunId !== undefined &&
          runs.some((run) => run.id === node.latestRunId && isSuccessfulRun(run));
        if (hasCompletedRun && !node.schedulerAuthorizedAt) {
          // Start dependencies decide whether work may begin. Once a durable run
          // completed without scheduler authorization, later reconciliation must
          // not rewrite that historical outcome for a merely pending prerequisite.
          // Failed required edges are handled above and still require attention.
          if (node.waitingOn.length > 0) {
            node.waitingOn = [];
            node.updatedAt = now;
          }
          continue;
        }
        computeWaiting(node, startInbound);
        const blocked = node.waitingOn.length > 0;
        if (blocked) {
          // A node reclaimed on this very tick reads `ready` only because its run
          // went away, not because work regressed under it. Flagging that as a
          // regression made the two rules fight: the reclaim reset the node every
          // tick and this branch re-flagged it, pinning the node and its graph in
          // `needs-attention` — which the background sweep skips, so nothing could
          // ever clear it.
          if (
            !reclaimed.has(node.id) &&
            ['ready', 'queued', 'running', 'gated', 'succeeded'].includes(node.status)
          ) {
            const regressionReason =
              'Start dependency regressed after this node became active; review queued/running work manually';
            if (node.backlogItemId && node.status === 'queued') {
              // Queue removal + backlog needs-attention via commitDependent:
              // cancelGraphQueuedItem restores the row if the dependent write throws
              // (best-effort same-unit recovery, not a multi-store transaction).
              const cancelled = await cancelGraphQueuedItem({
                workGraphId: snapshot.graph.id,
                workNodeId: node.id,
                reason: regressionReason,
                commitDependent: async () => {
                  await markBacklogItemNeedsAttention({
                    itemId: node.backlogItemId!,
                    reason: regressionReason,
                    clearQueueLink: true,
                  });
                },
              });
              if (!cancelled) {
                await markBacklogItemNeedsAttention({
                  itemId: node.backlogItemId,
                  reason: regressionReason,
                  clearQueueLink: false,
                });
              }
            }
            node.status = 'needs-attention';
            node.waitingOn = [
              ...node.waitingOn,
              {
                kind: 'policy',
                detail: regressionReason,
              },
            ];
            snapshot.graph.status = 'needs-attention';
            graphNeedsAttention = true;
          } else {
            node.status = 'waiting';
          }
          node.updatedAt = now;
          continue;
        }
        if (['queued', 'running', 'gated', 'succeeded', 'failed', 'skipped'].includes(node.status))
          continue;
        const requiredInbound = startInbound.filter((edge) => edge.required);
        const satisfiedInbound = requiredInbound.filter(
          (edge) => edge.status === 'satisfied' || edge.status === 'waived',
        );
        if (requiredInbound.length === satisfiedInbound.length) {
          runnable++;
          try {
            await executeNodeUnlock(snapshot, node, startInbound, now, unlockOptions);
          } catch (err) {
            recordNodeUnlockFailure(snapshot, node, inbound, now, errorMessage(err));
          }
          if (node.status === 'needs-attention') graphNeedsAttention = true;
        }
      }
      observeStackedParents(snapshot, runs, retargets, observeExternal);
      if (
        graphNeedsAttention ||
        snapshot.nodes.some(
          (node) =>
            isBacklogNode(node) &&
            node.status === 'needs-attention' &&
            !nodeHasOperatorCancelledRun(node, runs),
        )
      ) {
        snapshot.graph.status = 'needs-attention';
      } else {
        // Session nodes mirror live chats; they never hold a plan open or mark it failed.
        const dispatchNodes = snapshot.nodes.filter((node) => !isSessionNode(node));
        const failedNodes = dispatchNodes.filter((node) => node.status === 'failed');
        const hasUnsettledNodes = dispatchNodes.some(
          (node) => !['succeeded', 'skipped', 'failed'].includes(node.status),
        );
        const allDone =
          dispatchNodes.length > 0 &&
          dispatchNodes.every((node) => node.status === 'succeeded' || node.status === 'skipped');
        const allRequiredEdgesSettled = snapshot.edges.every(
          (edge) => !edge.required || edge.status === 'satisfied' || edge.status === 'waived',
        );
        const skippedOrFailedIds = new Set(
          dispatchNodes
            .filter((node) => node.status === 'skipped' || node.status === 'failed')
            .map((node) => node.id),
        );
        const allActiveRequiredEdgesSettled = snapshot.edges.every(
          (edge) =>
            !edge.required ||
            skippedOrFailedIds.has(edge.toNodeId) ||
            edge.status === 'satisfied' ||
            edge.status === 'waived',
        );
        // A stacked PR still owed a GitHub step keeps the graph swept.
        const stackStepOwed = dispatchNodes.some(
          (node) => !!nextStackStep(snapshot, node, runs, false),
        );
        if (allDone && allRequiredEdgesSettled && !stackStepOwed) {
          snapshot.graph.status = 'done';
        } else if (
          snapshot.nodes.length > 0 &&
          !hasUnsettledNodes &&
          !stackStepOwed &&
          failedNodes.length > 0
        ) {
          const allSkipDependents = failedNodes.every(
            (node) => effectiveFailurePolicy(snapshot, node) === 'skip-dependents',
          );
          const anyIsolated = failedNodes.some(
            (node) => effectiveFailurePolicy(snapshot, node) === 'isolate',
          );
          if (allSkipDependents && allActiveRequiredEdgesSettled) {
            snapshot.graph.status = 'done';
          } else if (anyIsolated) {
            snapshot.graph.status = 'needs-attention';
          } else {
            snapshot.graph.status = runnable === 0 ? 'waiting' : 'active';
          }
        } else {
          snapshot.graph.status = runnable === 0 ? 'waiting' : 'active';
        }
      }
      snapshot.graph.updatedAt = now;
      await persistNow(snapshot);
      emit(snapshot);
      updated.push(project(snapshot));
    }
    return { ok: true, graphs: updated };
  });
}

export async function gateResolve(
  params: {
    graphId?: string;
    gateId: string;
    nodeId?: string;
    edgeId?: string;
    reason: string;
    decision: 'approved' | 'rejected' | 'waived';
  },
  originator?: WorkOriginator,
): Promise<{ graph: WorkGraphProjection }> {
  const graphId = await withMutation(async () => {
    const matches = [...graphs.values()].flatMap((candidate) =>
      candidate.edges
        .filter(
          (edge) =>
            edge.condition.kind === 'manual' &&
            edge.condition.gateId === params.gateId &&
            (!params.graphId || edge.graphId === params.graphId) &&
            (!params.edgeId || edge.id === params.edgeId) &&
            (!params.nodeId || edge.toNodeId === params.nodeId),
        )
        .map((edge) => ({ snapshot: candidate, edge })),
    );
    if (matches.length === 0) throw new Error(`Manual graph gate not found: ${params.gateId}`);
    if (matches.length > 1) {
      throw new Error(
        `Manual graph gate ${params.gateId} is ambiguous; include graphId, edgeId, or nodeId`,
      );
    }
    const { snapshot, edge } = matches[0]!;
    snapshot.gates.push({
      ...params,
      graphId: snapshot.graph.id,
      edgeId: params.edgeId ?? edge.id,
      nodeId: params.nodeId ?? edge.toNodeId,
      resolvedAt: new Date().toISOString(),
    });
    if (snapshot.graph.status === 'waiting' || snapshot.graph.status === 'needs-attention')
      snapshot.graph.status = 'active';
    restampWorkGraph(snapshot, originator);
    await persistNow(snapshot);
    emit(snapshot);
    return snapshot.graph.id;
  });
  await schedulerTick({ graphId });
  return { graph: project(requireGraph(graphId)) };
}

export {
  DEFAULT_WORK_GRAPH_BACKGROUND_TICK_MS,
  type WorkGraphBackgroundTickHandle,
  type WorkGraphBackgroundTickOptions,
};

/** Returns true when at least one loaded work graph is scheduler-authoritative (`active` or `waiting`). */
export const hasActiveWorkGraphs = (): boolean =>
  [...graphs.values()].some((snapshot) => isSchedulerAuthoritativeGraph(snapshot.graph.status));

/** Start a periodic background ticker for active work graphs (ADR-075). */
export const startWorkGraphBackgroundTick = (
  options: WorkGraphBackgroundTickOptions = {},
): WorkGraphBackgroundTickHandle => {
  syncSessionNodeSubscriptions();
  return createWorkGraphBackgroundTicker(
    { hasActiveGraphs: hasActiveWorkGraphs, tick: () => schedulerTick({ observeExternal: true }) },
    options,
  );
};
