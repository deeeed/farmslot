/**
 * Deterministic `workGraph.proposeStackSplit` planner (ADR-077 Phase 3).
 *
 * Pure preview with zero side effects: validates ticket/title/slices input and
 * builds a deterministic 2–5 node stacked-PR proposal wired with `stacked-pr`
 * edges (`unlockOn: 'pr-opened'`, `inheritBranchBase: true`), directly ready
 * for callers to apply via `workGraph.addNodesBatch` + `workGraph.upsertEdge`.
 */

import { createHash } from 'node:crypto';

import {
  normalizeRunTags,
  WORK_GRAPH_ERROR_CODES,
  type WorkGraphProposeStackSplitParams,
  type WorkGraphProposeStackSplitResult,
  type WorkGraphSnapshot,
  type WorkGraphStackSplitProposedEdge,
  type WorkGraphStackSplitProposedNode,
  type WorkGraphStackSplitSliceInput,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

export const MIN_STACK_SPLIT_SLICES = 2;
export const MAX_STACK_SPLIT_SLICES = 5;
const DEFAULT_STACK_SPLIT_SLICES = 3;

interface DefaultSliceTemplate {
  label: string;
  summary: (subject: string) => string;
}

const DEFAULT_SLICE_TEMPLATES: Record<number, readonly DefaultSliceTemplate[]> = {
  2: [
    {
      label: 'Contracts & core implementation',
      summary: (subject) => `Define data contracts and core implementation for ${subject}.`,
    },
    {
      label: 'Integration & verification',
      summary: (subject) => `Wire end-to-end integration and automated tests for ${subject}.`,
    },
  ],
  3: [
    {
      label: 'Protocol & data contracts',
      summary: (subject) => `Define additive protocol types and schemas for ${subject}.`,
    },
    {
      label: 'Core implementation & wiring',
      summary: (subject) => `Implement core domain logic and service wiring for ${subject}.`,
    },
    {
      label: 'Tests & verification',
      summary: (subject) => `Add focused unit/integration tests and verification for ${subject}.`,
    },
  ],
  4: [
    {
      label: 'Protocol & data contracts',
      summary: (subject) => `Define additive protocol types and schemas for ${subject}.`,
    },
    {
      label: 'Core domain logic',
      summary: (subject) => `Implement pure domain logic for ${subject}.`,
    },
    {
      label: 'Service wiring & integration',
      summary: (subject) => `Connect runtime orchestration and RPC handlers for ${subject}.`,
    },
    {
      label: 'Tests & verification',
      summary: (subject) => `Add automated unit/integration test coverage for ${subject}.`,
    },
  ],
  5: [
    {
      label: 'Protocol & data contracts',
      summary: (subject) => `Define additive protocol types and schemas for ${subject}.`,
    },
    {
      label: 'Core domain logic',
      summary: (subject) => `Implement pure domain logic for ${subject}.`,
    },
    {
      label: 'State & persistence wiring',
      summary: (subject) => `Wire state updates and persistence for ${subject}.`,
    },
    {
      label: 'API & orchestration integration',
      summary: (subject) => `Expose RPC/orchestration entrypoints for ${subject}.`,
    },
    {
      label: 'Tests & verification',
      summary: (subject) => `Add automated unit/integration test coverage for ${subject}.`,
    },
  ],
};

function invalidSplitParams(message: string): never {
  throw new GatewayMethodError(WORK_GRAPH_ERROR_CODES.INVALID_PARAMS, message);
}

function normalizeStringList(values: readonly string[] | undefined): string[] | undefined {
  if (!values) return undefined;
  const cleaned = values.map((item) => item.trim()).filter(Boolean);
  return cleaned.length > 0 ? [...new Set(cleaned)] : undefined;
}

function extractDescriptionBullets(description: string | undefined): string[] {
  if (!description?.trim()) return [];
  const bullets: string[] = [];
  for (const rawLine of description.split(/\r?\n/)) {
    const match = rawLine.trim().match(/^(?:[-*]|\d+[.)])\s+(.+)$/);
    const item = match?.[1]?.trim();
    if (item) bullets.push(item);
  }
  return bullets;
}

function validateAndNormalizeExplicitSlices(
  slices: readonly WorkGraphStackSplitSliceInput[],
  sourceTitle: string,
): Array<{ title: string; summary: string; scopeHints?: string[]; tags?: string[] }> {
  if (!Array.isArray(slices)) {
    invalidSplitParams('workGraph.proposeStackSplit slices must be an array');
  }
  if (slices.length < MIN_STACK_SPLIT_SLICES || slices.length > MAX_STACK_SPLIT_SLICES) {
    invalidSplitParams(
      `workGraph.proposeStackSplit requires between ${MIN_STACK_SPLIT_SLICES} and ${MAX_STACK_SPLIT_SLICES} slices (received ${slices.length})`,
    );
  }
  return slices.map((slice, index) => {
    if (!slice || typeof slice !== 'object') {
      invalidSplitParams(`workGraph.proposeStackSplit slice ${index + 1} must be an object`);
    }
    const title = typeof slice.title === 'string' ? slice.title.trim() : '';
    if (!title) {
      invalidSplitParams(
        `workGraph.proposeStackSplit slice ${index + 1} requires a non-empty title`,
      );
    }
    const summary =
      typeof slice.summary === 'string' && slice.summary.trim()
        ? slice.summary.trim()
        : `Scoped PR slice ${index + 1}/${slices.length} for ${sourceTitle}: ${title}`;
    const scopeHints = normalizeStringList(slice.scopeHints);
    const tags = normalizeRunTags(slice.tags);
    return {
      title,
      summary,
      ...(scopeHints ? { scopeHints } : {}),
      ...(tags.length > 0 ? { tags } : {}),
    };
  });
}

function deriveDeterministicSlices(
  title: string,
  ticket: string | undefined,
  description: string | undefined,
  maxSlices: number | undefined,
): Array<{ title: string; summary: string; scopeHints?: string[]; tags?: string[] }> {
  const count = maxSlices ?? DEFAULT_STACK_SPLIT_SLICES;
  if (
    !Number.isInteger(count) ||
    count < MIN_STACK_SPLIT_SLICES ||
    count > MAX_STACK_SPLIT_SLICES
  ) {
    invalidSplitParams(
      `workGraph.proposeStackSplit maxSlices must be an integer between ${MIN_STACK_SPLIT_SLICES} and ${MAX_STACK_SPLIT_SLICES}`,
    );
  }
  const subject = ticket ? `${ticket}: ${title}` : title;
  const bullets = extractDescriptionBullets(description);
  if (bullets.length >= MIN_STACK_SPLIT_SLICES) {
    const selected = bullets.slice(0, Math.min(bullets.length, count));
    return selected.map((bullet, index) => ({
      title: `${subject} [${index + 1}/${selected.length}] ${bullet}`,
      summary: `Scoped stack slice ${index + 1}/${selected.length}: ${bullet}`,
    }));
  }
  const templates = DEFAULT_SLICE_TEMPLATES[count] ?? DEFAULT_SLICE_TEMPLATES[3]!;
  return templates.map((template, index) => ({
    title: `${subject} [${index + 1}/${templates.length}] ${template.label}`,
    summary: template.summary(subject),
  }));
}

function deterministicProposalHash(seed: unknown): string {
  return createHash('sha256').update(JSON.stringify(seed)).digest('hex').slice(0, 12);
}

function buildProposedNode(
  hash: string,
  index: number,
  total: number,
  slice: { title: string; summary: string; scopeHints?: string[]; tags?: string[] },
  context: {
    project: string;
    ticket?: string;
    pinnedSlotId?: string;
    sharedTags: string[];
  },
): WorkGraphStackSplitProposedNode {
  const order = index + 1;
  const nodeId = `wn_split_${hash}_${order}`;
  const mergedTags = normalizeRunTags([...context.sharedTags, ...(slice.tags ?? []), 'stacked-pr']);
  const descriptionParts = [slice.summary];
  if (context.ticket) {
    descriptionParts.push(`Source ticket: ${context.ticket} (part ${order}/${total})`);
  }
  if (slice.scopeHints?.length) {
    descriptionParts.push(`Scope hints: ${slice.scopeHints.join(', ')}`);
  }
  return {
    nodeId,
    order,
    title: slice.title,
    summary: slice.summary,
    ...(slice.scopeHints ? { scopeHints: slice.scopeHints } : {}),
    ...(mergedTags.length > 0 ? { tags: mergedTags } : {}),
    batchItem: {
      id: nodeId,
      kind: 'backlog',
      ...(context.pinnedSlotId ? { pinnedSlotId: context.pinnedSlotId } : {}),
      laneOrder: order * 10,
      ...(mergedTags.length > 0 ? { tags: mergedTags } : {}),
      createBacklog: {
        project: context.project,
        title: slice.title,
        sourceKind: 'manual',
        flowType: 'dev',
        notes: descriptionParts.join('\n\n'),
        ...(mergedTags.length > 0 ? { tags: mergedTags } : {}),
      },
    },
  };
}

function buildProposedEdge(
  hash: string,
  fromNode: WorkGraphStackSplitProposedNode,
  toNode: WorkGraphStackSplitProposedNode,
): WorkGraphStackSplitProposedEdge {
  const edgeId = `we_split_${hash}_${fromNode.order}_${toNode.order}`;
  return {
    edgeId,
    fromNodeId: fromNode.nodeId,
    toNodeId: toNode.nodeId,
    kind: 'stacked-pr',
    unlockOn: 'pr-opened',
    inheritBranchBase: true,
    edgeSpec: {
      id: edgeId,
      fromNodeId: fromNode.nodeId,
      toNodeId: toNode.nodeId,
      condition: { kind: 'published', trigger: 'pr-opened' },
      blocks: 'start',
      required: true,
      inheritBranchBase: true,
      unlock: { kind: 'enqueue' },
    },
  };
}

/**
 * Pure, side-effect-free stack split planner for `workGraph.proposeStackSplit`.
 */
export function proposeStackSplit(
  params: WorkGraphProposeStackSplitParams,
  lookupGraph?: (graphId: string) => Pick<WorkGraphSnapshot, 'graph' | 'nodes'> | undefined,
): WorkGraphProposeStackSplitResult {
  if (!params || typeof params !== 'object') {
    invalidSplitParams('workGraph.proposeStackSplit requires a request object');
  }
  const title = typeof params.title === 'string' ? params.title.trim() : '';
  if (!title) {
    invalidSplitParams('workGraph.proposeStackSplit requires a non-empty title');
  }
  const ticket =
    typeof params.ticket === 'string' && params.ticket.trim() ? params.ticket.trim() : undefined;
  const graphId =
    typeof params.graphId === 'string' && params.graphId.trim() ? params.graphId.trim() : undefined;
  let resolvedProject =
    typeof params.project === 'string' && params.project.trim() ? params.project.trim() : undefined;

  if (graphId) {
    const graphSnapshot = lookupGraph?.(graphId);
    if (!graphSnapshot) {
      invalidSplitParams(`Work graph not found: ${graphId}`);
    }
    if (resolvedProject && resolvedProject !== graphSnapshot.graph.project) {
      invalidSplitParams(
        `Project '${resolvedProject}' does not match work graph '${graphId}' project '${graphSnapshot.graph.project}'`,
      );
    }
    resolvedProject = graphSnapshot.graph.project;
  }

  if (!resolvedProject) {
    invalidSplitParams('workGraph.proposeStackSplit requires project or graphId');
  }

  const normalizedSlices =
    params.slices !== undefined
      ? validateAndNormalizeExplicitSlices(params.slices, title)
      : deriveDeterministicSlices(title, ticket, params.description, params.maxSlices);

  const pinnedSlotId =
    typeof params.pinnedSlotId === 'string' && params.pinnedSlotId.trim()
      ? params.pinnedSlotId.trim()
      : undefined;
  const sharedTags = normalizeRunTags(params.tags);

  const hash = deterministicProposalHash({
    project: resolvedProject,
    graphId: graphId ?? null,
    ticket: ticket ?? null,
    title,
    slices: normalizedSlices.map((slice) => ({
      title: slice.title,
      summary: slice.summary,
      scopeHints: slice.scopeHints ?? [],
    })),
  });

  const nodes = normalizedSlices.map((slice, index) =>
    buildProposedNode(hash, index, normalizedSlices.length, slice, {
      project: resolvedProject,
      ticket,
      pinnedSlotId,
      sharedTags,
    }),
  );

  const edges: WorkGraphStackSplitProposedEdge[] = [];
  for (let i = 0; i < nodes.length - 1; i += 1) {
    edges.push(buildProposedEdge(hash, nodes[i]!, nodes[i + 1]!));
  }

  return {
    dryRun: true,
    proposal: {
      proposalId: `wsp_${hash}`,
      project: resolvedProject,
      ...(graphId ? { graphId } : {}),
      ...(ticket ? { ticket } : {}),
      sourceTitle: title,
      nodes,
      edges,
    },
  };
}
