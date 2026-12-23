import { randomUUID } from 'node:crypto';

import {
  type BacklogCreateInput,
  type BacklogItem,
  CLONEABLE_WORK_GRAPH_STATUSES,
  type WorkEdge,
  type WorkGraphCloneNotice,
  type WorkGraphCloneParams,
  type WorkGraphCloneResult,
  type WorkNode,
} from '@farmslot/protocol';

import { assertBacklogSpecReady } from '../backlog/spec-file.js';
import {
  attachBacklogItemToWorkNode,
  createBacklogItem,
  deleteBacklogItem,
  detachBacklogItemFromWorkNode,
  getBacklogItemSnapshot,
  markBacklogItemReady,
} from '../backlog/store.js';
import type { WorkOriginator } from '../security/work-originator.js';

import { invalidWorkGraphParams, type WorkGraphRecord } from './interactive-edges.js';
import { workGraphRuntime } from './runtime-registry.js';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function cloneTitle(source: string, requested: string | undefined): string {
  return requested?.trim() || `${source.replace(/ \(copy\)$/, '')} (copy)`;
}

/** The task definition only: run state, queue links, shipped facts and roadmap origin stay behind. */
function copyBacklogInput(item: BacklogItem): BacklogCreateInput {
  const {
    project,
    title,
    sourceKind,
    sourceRef,
    sourceUrl,
    flowType,
    notes,
    tags,
    specPath,
    priority,
    allowedSlots,
    autoDispatch,
    runner,
    model,
    scripted,
    effort,
    taskTemplate,
    domain,
    app,
    prepareProfile,
    mode,
    devInteractiveProfile,
    reviewMode,
    reviewPolicy,
    waitPolicy,
    reviewSequence,
    reviewContext,
    reviewSequenceContext,
    completionPolicy,
    pipelineReview,
    skipPrepare,
    launchPlan,
  } = item;
  return structuredClone({
    project,
    title,
    sourceKind,
    // A manual ref names one task; the copy gets the next number.
    sourceRef: sourceKind === 'manual' ? undefined : sourceRef,
    sourceUrl,
    flowType,
    notes,
    tags,
    specPath,
    priority,
    allowedSlots,
    autoDispatch,
    runner,
    model,
    scripted,
    effort,
    taskTemplate,
    domain,
    app,
    prepareProfile,
    mode,
    devInteractiveProfile,
    reviewMode,
    reviewPolicy,
    waitPolicy,
    reviewSequence,
    reviewContext,
    reviewSequenceContext,
    completionPolicy,
    pipelineReview,
    skipPrepare,
    launchPlan,
    status: 'candidate',
  });
}

interface CloneContext {
  graphId: string;
  now: string;
  originator: WorkOriginator;
  createdBacklogIds: string[];
  notices: WorkGraphCloneNotice[];
}

async function cloneBacklogItem(
  source: BacklogItem,
  node: WorkNode,
  context: CloneContext,
): Promise<{ item: BacklogItem; unpinned: boolean }> {
  const notice = (kind: WorkGraphCloneNotice['kind'], detail: string) =>
    context.notices.push({ nodeId: node.id, title: source.title, kind, detail });
  const input = copyBacklogInput(source);
  // The source spec may be gone; `not-ready` below reports it instead of refusing the whole plan.
  const copyOptions = { allowUnreadySpec: true };
  let unpinned = false;
  let created: BacklogItem;
  try {
    created = (await createBacklogItem(input, context.originator, copyOptions)).item;
  } catch (error) {
    if (!input.allowedSlots?.length) throw error;
    // An old plan can name a slot that left the pool. Copy the step without its slots and say so;
    // any other cause fails again here and refuses the clone.
    const { allowedSlots: _retired, ...withoutSlots } = input;
    created = (await createBacklogItem(withoutSlots, context.originator, copyOptions)).item;
    unpinned = true;
    notice('unpinned', errorText(error));
  }
  context.createdBacklogIds.push(created.id);
  try {
    if (source.status === 'candidate') await assertBacklogSpecReady(created);
    else created = (await markBacklogItemReady({ itemId: created.id }, context.originator)).item;
  } catch (error) {
    // The source spec may be gone; the step stays a candidate the operator can finish.
    notice('not-ready', errorText(error));
  }
  return { item: created, unpinned };
}

async function cloneNode(
  source: WorkNode,
  context: CloneContext,
): Promise<WorkNode | WorkGraphCloneNotice> {
  const skipped = (title: string, detail: string): WorkGraphCloneNotice => ({
    nodeId: source.id,
    title,
    kind: 'skipped',
    detail,
  });
  if (source.kind === 'session')
    return skipped(source.session?.label ?? source.id, 'Sessions belong to the original plan');
  const base: WorkNode = {
    id: source.id,
    graphId: context.graphId,
    kind: source.kind,
    ...(source.tags ? { tags: [...source.tags] } : {}),
    ...(source.baseRef ? { baseRef: source.baseRef } : {}),
    ...(source.laneOrder !== undefined ? { laneOrder: source.laneOrder } : {}),
    ...(source.onFailure ? { onFailure: source.onFailure } : {}),
    status: 'planned',
    waitingOn: [],
    updatedAt: context.now,
  };
  if (source.kind === 'reference') {
    return source.reference
      ? { ...base, reference: structuredClone(source.reference) }
      : skipped(source.id, 'The reference has no details to copy');
  }
  const item = source.backlogItemId ? getBacklogItemSnapshot(source.backlogItemId) : null;
  if (!item) return skipped(source.id, 'Its backlog item no longer exists');
  const copy = await cloneBacklogItem(item, source, context);
  await attachBacklogItemToWorkNode(
    { itemId: copy.item.id, graphId: context.graphId, nodeId: source.id },
    context.originator,
  );
  return {
    ...base,
    backlogItemId: copy.item.id,
    ...(source.pinnedSlotId && !copy.unpinned ? { pinnedSlotId: source.pinnedSlotId } : {}),
  };
}

function cloneEdge(edge: WorkEdge, graphId: string): WorkEdge {
  const { evidence: _evidence, lastEvaluatedAt: _evaluated, ...definition } = structuredClone(edge);
  return { ...definition, graphId, status: 'pending' };
}

async function discardClone(context: CloneContext): Promise<void> {
  for (const itemId of [...context.createdBacklogIds].reverse()) {
    try {
      const item = getBacklogItemSnapshot(itemId);
      if (item?.workNodeId)
        await detachBacklogItemFromWorkNode(
          { itemId, graphId: context.graphId, nodeId: item.workNodeId },
          context.originator,
        );
      await deleteBacklogItem(itemId);
    } catch (error) {
      // Keep removing the rest; the clone's own failure is what the caller sees.
      console.error(`[work-graph] clone rollback kept backlog ${itemId}: ${errorText(error)}`);
    }
  }
}

/**
 * `workGraph.clone`: rebuilds an archived or settled plan as a new draft. Steps get their own
 * backlog items, so the source plan and its runs are never touched and nothing is dispatched.
 */
export async function cloneWorkGraph(
  params: WorkGraphCloneParams,
  originator: WorkOriginator,
): Promise<WorkGraphCloneResult> {
  if (typeof params?.graphId !== 'string' || !params.graphId.trim())
    invalidWorkGraphParams('graphId is required');
  if (params.title !== undefined && typeof params.title !== 'string')
    invalidWorkGraphParams('title must be a string');
  const runtime = workGraphRuntime();
  return runtime.withMutation(async () => {
    const source = runtime.requireGraph(params.graphId);
    if (!CLONEABLE_WORK_GRAPH_STATUSES.has(source.graph.status))
      throw new Error(
        `workGraph.clone copies archived or settled plans; this plan is ${source.graph.status} and can be edited directly`,
      );
    const now = new Date().toISOString();
    const title = cloneTitle(source.graph.title, params.title);
    const suffix = randomUUID().slice(0, 8);
    const context: CloneContext = {
      graphId: `${runtime.normalizeId('wg', undefined, title)}-${suffix}`,
      now,
      originator,
      createdBacklogIds: [],
      notices: [],
    };
    const snapshot: WorkGraphRecord = {
      graph: {
        id: context.graphId,
        version: 1,
        project: source.graph.project,
        title,
        source: structuredClone(source.graph.source),
        ...(source.graph.tags ? { tags: [...source.graph.tags] } : {}),
        status: 'planning',
        defaultFailurePolicy: source.graph.defaultFailurePolicy,
        scheduler: {},
        createdAt: now,
        updatedAt: now,
      },
      nodes: [],
      edges: [],
      gates: [],
      ledger: [],
      originator: structuredClone(originator),
    };
    try {
      for (const node of source.nodes) {
        const copy = await cloneNode(node, context);
        if ('detail' in copy) context.notices.push(copy);
        else snapshot.nodes.push(copy);
      }
      const copiedIds = new Set(snapshot.nodes.map((node) => node.id));
      snapshot.edges = source.edges
        .filter((edge) => copiedIds.has(edge.fromNodeId) && copiedIds.has(edge.toNodeId))
        .map((edge) => cloneEdge(edge, context.graphId));
      for (const node of snapshot.nodes) {
        const upstream = source.nodes
          .find((candidate) => candidate.id === node.id)
          ?.upstreamBaseNodeIds?.filter((id) => copiedIds.has(id));
        if (upstream?.length) node.upstreamBaseNodeIds = upstream;
      }
      runtime.insertGraphRecord(snapshot);
      await runtime.persistNow(snapshot);
    } catch (error) {
      if (runtime.findGraph(context.graphId)) await runtime.removeGraphRecord(context.graphId);
      await discardClone(context);
      throw error;
    }
    runtime.emit(snapshot);
    return {
      graph: runtime.project(snapshot),
      sourceGraphId: source.graph.id,
      notices: context.notices,
    };
  });
}
