import type {
  BacklogItem,
  FlowType,
  RunListRow,
  SlotStatus,
  WorkEdge,
  WorkGraphProjection,
  WorkNode,
  WorkNodeKind,
} from '@farmslot/protocol';
import { isTerminalRunStatus, taskTitleText } from '@farmslot/protocol';

import type { GlobalFilters } from '../../state.js';
import { filterSlotsByGlobalFilters } from '../terminal/split-view-model.js';

import type {
  WorkGraphExecutionOverlay,
  WorkGraphExecutionStatus,
  WorkGraphNodeExecutionView,
  WorkGraphNodeMultiplexBadge,
} from './work-graph-execution-overlay.js';
import { formatWorkGraphEdgeBadge, type WorkGraphEdgeBadgeKind } from './work-graph-layout.js';
export {
  buildEdgeUpsertInput,
  EDGE_RELATION_PRESETS,
  type EdgeRelationPreset,
  edgeRelationPresetForEdge,
  type EdgeRelationPresetOption,
  formatGraphMutationError,
} from './work-graph-edge-presets.js';

export const AUTO_SWIMLANE_ID = '__auto__';

export type SwimlaneLifecycleTone =
  | 'queued'
  | 'running'
  | 'parked'
  | 'restore'
  | 'done'
  | 'waiting'
  | 'ready'
  | 'attention'
  | 'failed'
  | 'reference';

export interface SwimlaneCardBadge {
  label: string;
  tone: SwimlaneLifecycleTone;
}

export interface SwimlaneCardEdgeRef {
  edge: WorkEdge;
  badgeKind: WorkGraphEdgeBadgeKind;
  badgeText: string;
  peerNodeId: string;
  peerTitle: string;
}

export interface SwimlaneCard {
  nodeId: string;
  graphId: string;
  kind: WorkNodeKind;
  draggable: boolean;
  title: string;
  ticketRef: string;
  flowType: FlowType | null;
  pinnedSlotId: string | null;
  assignedSlotId: string | null;
  laneOrder: number;
  lifecycleBadge: SwimlaneCardBadge;
  executionStatus: WorkGraphExecutionStatus;
  multiplexBadge?: WorkGraphNodeMultiplexBadge;
  incomingEdges: SwimlaneCardEdgeRef[];
  outgoingEdges: SwimlaneCardEdgeRef[];
  primaryDependencyLabel: string;
  runId?: string;
  prNumber?: number;
}

export interface SwimlaneLane {
  id: string;
  slotId: string | null;
  label: string;
  subtitle: string;
  isAuto: boolean;
  slotStatus?: SlotStatus;
  occupancyLabel: string;
  occupancyTone: 'ready' | 'busy' | 'warn' | 'muted';
  cards: SwimlaneCard[];
}

export interface ParkedTrayItem {
  runId: string;
  nodeId?: string;
  title: string;
  ticketRef: string;
  project: string;
  prNumber?: number;
  statusLabel: string;
  tone: 'ci' | 'restore' | 'decision' | 'parked';
  branch?: string;
}

export interface SwimlanesBoardModel {
  lanes: SwimlaneLane[];
  parkedTray: ParkedTrayItem[];
  eligibleSlotIds: string[];
}

function lifecycleBadgeForView(
  view: WorkGraphNodeExecutionView | undefined,
  node: WorkNode,
): SwimlaneCardBadge {
  if (view?.multiplexBadge === 'Restore queued') {
    return { label: 'Restore queued', tone: 'restore' };
  }
  if (view?.multiplexBadge === 'Parked · CI watch') {
    return { label: 'Parked · 0 slots', tone: 'parked' };
  }
  if (view?.multiplexBadge === 'Parked (0 slots)') {
    return { label: 'Parked · 0 slots', tone: 'parked' };
  }
  const status = view?.executionStatus ?? node.status;
  switch (status) {
    case 'running':
    case 'dispatching':
      return { label: 'Running', tone: 'running' };
    case 'queued':
    case 'waiting-for-slot':
      return { label: 'Queued', tone: 'queued' };
    case 'succeeded':
      return { label: 'Done', tone: 'done' };
    case 'skipped':
      return { label: 'Skipped', tone: 'done' };
    case 'failed':
      return { label: 'Failed', tone: 'failed' };
    case 'needs-attention':
    case 'config-blocked':
    case 'gated':
      return { label: 'Attention', tone: 'attention' };
    case 'dependency-blocked':
    case 'waiting':
      return { label: 'Waiting', tone: 'waiting' };
    case 'reference':
      return { label: 'Reference', tone: 'reference' };
    default:
      return { label: 'Ready', tone: 'ready' };
  }
}

function slotOccupancy(slot: SlotStatus): { label: string; tone: SwimlaneLane['occupancyTone'] } {
  if (slot.enabled === false || slot.lifecycle === 'disabled') {
    return { label: 'Disabled', tone: 'muted' };
  }
  if (slot.agent === 'working' || slot.lifecycle === 'busy') {
    return { label: slot.phase ? `Busy · ${slot.phase}` : 'Busy', tone: 'busy' };
  }
  if (slot.lifecycle === 'held' || slot.lifecycle === 'manual') {
    return { label: slot.lifecycle === 'manual' ? 'Manual' : 'Held', tone: 'warn' };
  }
  return { label: 'Ready', tone: 'ready' };
}

function isRunParkedForTray(run: RunListRow): boolean {
  if (isTerminalRunStatus(run.status)) return false;
  const park = run.park;
  const parkActive = Boolean(park && park.phase !== 'restored' && park.phase !== 'cancelled');
  return (
    run.detachedCiWatch === true ||
    Boolean(
      parkActive &&
      (park?.detachedCiWatch || park?.slotDisposition === 'freed' || park?.restorePending),
    )
  );
}

function buildParkedTrayItem(
  run: RunListRow,
  nodeId: string | undefined,
  backlogById: Map<string, BacklogItem>,
): ParkedTrayItem {
  const item = run.backlogItemId ? backlogById.get(run.backlogItemId) : undefined;
  const park = run.park;
  const parkActive = Boolean(park && park.phase !== 'restored' && park.phase !== 'cancelled');
  let statusLabel = 'Parked · 0 slots';
  let tone: ParkedTrayItem['tone'] = 'parked';
  if (parkActive && park?.restorePending) {
    statusLabel = 'Restore queued';
    tone = 'restore';
  } else if (run.detachedCiWatch === true || (parkActive && park?.detachedCiWatch)) {
    statusLabel = 'Detached CI Watch';
    tone = 'ci';
  } else if (
    run.status === 'needs-decision' ||
    run.status === 'human-gating' ||
    run.status === 'blocked'
  ) {
    statusLabel = 'Needs Decision';
    tone = 'decision';
  }
  return {
    runId: run.id,
    ...(nodeId ? { nodeId } : {}),
    title: taskTitleText(item?.title ?? run.summary ?? run.ticketOrPr),
    ticketRef: item?.sourceRef || run.ticketOrPr || run.id,
    project: run.project,
    ...(run.prNumber ? { prNumber: run.prNumber } : {}),
    statusLabel,
    tone,
    ...(run.branch ? { branch: run.branch } : {}),
  };
}

function resolveCardPinnedSlot(
  node: WorkNode,
  backlogItem: BacklogItem | undefined,
): string | null {
  if (node.pinnedSlotId?.trim()) return node.pinnedSlotId.trim();
  if (backlogItem?.allowedSlots?.length === 1 && backlogItem.allowedSlots[0]?.trim()) {
    return backlogItem.allowedSlots[0].trim();
  }
  return null;
}

function resolveCardAssignedLane(
  node: WorkNode,
  pinnedSlotId: string | null,
  view: WorkGraphNodeExecutionView | undefined,
  knownLaneIds: ReadonlySet<string>,
): string | null {
  if (pinnedSlotId && knownLaneIds.has(pinnedSlotId)) return pinnedSlotId;
  const run = view?.run;
  if (
    run &&
    !isTerminalRunStatus(run.status) &&
    !isRunParkedForTray(run) &&
    run.slotId &&
    knownLaneIds.has(run.slotId)
  ) {
    return run.slotId;
  }
  return null;
}

function collectEligibleSlots(
  graph: WorkGraphProjection,
  slots: readonly SlotStatus[],
  globalFilters: GlobalFilters,
  backlogById: Map<string, BacklogItem>,
): { physicalSlots: SlotStatus[]; extraPinnedSlotIds: string[] } {
  const filteredSlots = filterSlotsByGlobalFilters([...slots], globalFilters)
    .filter((slot) => slot.project === graph.graph.project && slot.enabled !== false)
    .sort((a, b) => a.machine.localeCompare(b.machine) || a.slot.localeCompare(b.slot));
  const seen = new Set(filteredSlots.map((slot) => slot.slot));
  const extraPinnedSlotIds: string[] = [];
  for (const node of graph.nodes) {
    const item = node.backlogItemId ? backlogById.get(node.backlogItemId) : undefined;
    const pinned = resolveCardPinnedSlot(node, item);
    if (pinned && !seen.has(pinned)) {
      seen.add(pinned);
      extraPinnedSlotIds.push(pinned);
    }
  }
  return { physicalSlots: filteredSlots, extraPinnedSlotIds };
}

function buildSwimlaneCard(params: {
  graph: WorkGraphProjection;
  node: WorkNode;
  view: WorkGraphNodeExecutionView | undefined;
  item: BacklogItem | undefined;
  titleByNodeId: Map<string, string>;
  knownLaneIds: ReadonlySet<string>;
}): SwimlaneCard {
  const { graph, node, view, item, titleByNodeId, knownLaneIds } = params;
  const pinnedSlotId = resolveCardPinnedSlot(node, item);
  const assignedSlotId = resolveCardAssignedLane(node, pinnedSlotId, view, knownLaneIds);
  const incomingEdges: SwimlaneCardEdgeRef[] = graph.edges
    .filter((edge) => edge.toNodeId === node.id)
    .map((edge) => {
      const badge = formatWorkGraphEdgeBadge(edge);
      return {
        edge,
        badgeKind: badge.kind,
        badgeText: badge.text,
        peerNodeId: edge.fromNodeId,
        peerTitle: titleByNodeId.get(edge.fromNodeId) ?? edge.fromNodeId,
      };
    });
  const outgoingEdges: SwimlaneCardEdgeRef[] = graph.edges
    .filter((edge) => edge.fromNodeId === node.id)
    .map((edge) => {
      const badge = formatWorkGraphEdgeBadge(edge);
      return {
        edge,
        badgeKind: badge.kind,
        badgeText: badge.text,
        peerNodeId: edge.toNodeId,
        peerTitle: titleByNodeId.get(edge.toNodeId) ?? edge.toNodeId,
      };
    });
  const firstIncoming = incomingEdges[0];
  return {
    nodeId: node.id,
    graphId: graph.graph.id,
    kind: node.kind,
    draggable: node.kind === 'backlog' && Boolean(node.backlogItemId),
    title: titleByNodeId.get(node.id) ?? node.id,
    ticketRef: item?.sourceRef || node.reference?.ref || node.id,
    flowType: item?.flowType ?? null,
    pinnedSlotId,
    assignedSlotId,
    laneOrder: node.laneOrder ?? item?.priority ?? Number.MAX_SAFE_INTEGER,
    lifecycleBadge: lifecycleBadgeForView(view, node),
    executionStatus: view?.executionStatus ?? 'ready',
    ...(view?.multiplexBadge ? { multiplexBadge: view.multiplexBadge } : {}),
    incomingEdges,
    outgoingEdges,
    primaryDependencyLabel: firstIncoming
      ? `${firstIncoming.badgeText} ${firstIncoming.peerTitle}`
      : '',
    ...(view?.run ? { runId: view.run.id } : {}),
    ...(view?.run?.prNumber ? { prNumber: view.run.prNumber } : {}),
  };
}

function buildInitialLanes(
  physicalSlots: readonly SlotStatus[],
  extraPinnedSlotIds: readonly string[],
): { laneMap: Map<string, SwimlaneLane>; autoLane: SwimlaneLane } {
  const laneMap = new Map<string, SwimlaneLane>();
  for (const slot of physicalSlots) {
    const occ = slotOccupancy(slot);
    laneMap.set(slot.slot, {
      id: slot.slot,
      slotId: slot.slot,
      label: slot.slot,
      subtitle: [slot.machine, slot.branch || 'main'].filter(Boolean).join(' · '),
      isAuto: false,
      slotStatus: slot,
      occupancyLabel: occ.label,
      occupancyTone: occ.tone,
      cards: [],
    });
  }
  for (const extraSlotId of extraPinnedSlotIds) {
    laneMap.set(extraSlotId, {
      id: extraSlotId,
      slotId: extraSlotId,
      label: extraSlotId,
      subtitle: 'Pinned slot (offline or filtered)',
      isAuto: false,
      occupancyLabel: 'Offline',
      occupancyTone: 'muted',
      cards: [],
    });
  }
  const autoLane: SwimlaneLane = {
    id: AUTO_SWIMLANE_ID,
    slotId: null,
    label: 'Auto / Any Eligible Slot',
    subtitle: 'Scheduler places ready work onto the next free slot',
    isAuto: true,
    occupancyLabel: 'Auto pool',
    occupancyTone: 'ready',
    cards: [],
  };
  return { laneMap, autoLane };
}

export function buildSwimlanesBoardModel(input: {
  graph: WorkGraphProjection;
  overlay: WorkGraphExecutionOverlay;
  backlogItems: readonly BacklogItem[];
  runs: readonly RunListRow[];
  slots: readonly SlotStatus[];
  globalFilters?: GlobalFilters;
}): SwimlanesBoardModel {
  const backlogById = new Map(input.backlogItems.map((item) => [item.id, item]));
  const globalFilters = input.globalFilters ?? { projects: [], machines: [] };
  const { physicalSlots, extraPinnedSlotIds } = collectEligibleSlots(
    input.graph,
    input.slots,
    globalFilters,
    backlogById,
  );
  const { laneMap, autoLane } = buildInitialLanes(physicalSlots, extraPinnedSlotIds);
  const titleByNodeId = new Map<string, string>();
  for (const node of input.graph.nodes) {
    const view = input.overlay.byNodeId.get(node.id);
    const item = node.backlogItemId ? backlogById.get(node.backlogItemId) : undefined;
    titleByNodeId.set(node.id, view?.title ?? item?.title ?? node.reference?.title ?? node.id);
  }

  const knownLaneIds = new Set(laneMap.keys());
  const parkedRunById = new Map<string, ParkedTrayItem>();
  for (const node of input.graph.nodes) {
    const view = input.overlay.byNodeId.get(node.id);
    const item = node.backlogItemId ? backlogById.get(node.backlogItemId) : undefined;
    const card = buildSwimlaneCard({
      graph: input.graph,
      node,
      view,
      item,
      titleByNodeId,
      knownLaneIds,
    });
    const targetLane = card.assignedSlotId
      ? (laneMap.get(card.assignedSlotId) ?? autoLane)
      : autoLane;
    targetLane.cards.push(card);
    if (view?.run && isRunParkedForTray(view.run)) {
      parkedRunById.set(view.run.id, buildParkedTrayItem(view.run, node.id, backlogById));
    }
  }

  for (const run of input.runs) {
    if (run.project !== input.graph.graph.project) continue;
    if (!isRunParkedForTray(run) || parkedRunById.has(run.id)) continue;
    parkedRunById.set(run.id, buildParkedTrayItem(run, run.workNodeId, backlogById));
  }

  const sortCards = (cards: SwimlaneCard[]) =>
    cards.sort((a, b) => a.laneOrder - b.laneOrder || a.nodeId.localeCompare(b.nodeId));
  for (const lane of laneMap.values()) sortCards(lane.cards);
  sortCards(autoLane.cards);

  return {
    lanes: [...laneMap.values(), autoLane],
    parkedTray: [...parkedRunById.values()],
    eligibleSlotIds: physicalSlots.map((slot) => slot.slot),
  };
}

export function computeLaneReorderPlan(options: {
  lanes: readonly SwimlaneLane[];
  draggedNodeId: string;
  targetSlotId: string | null;
  targetIndex?: number;
}): { slotId: string | null; orderedNodeIds: string[]; changed: boolean } {
  const targetLane = options.lanes.find((lane) => lane.slotId === options.targetSlotId);
  if (!targetLane) {
    return { slotId: options.targetSlotId, orderedNodeIds: [], changed: false };
  }
  const sourceLane = options.lanes.find((lane) =>
    lane.cards.some((card) => card.nodeId === options.draggedNodeId),
  );
  const draggedCard = sourceLane?.cards.find((card) => card.nodeId === options.draggedNodeId);
  if (!draggedCard || !draggedCard.draggable) {
    return { slotId: options.targetSlotId, orderedNodeIds: [], changed: false };
  }

  const currentTargetIds = targetLane.cards
    .filter((card) => card.draggable)
    .map((card) => card.nodeId);
  const withoutDragged = currentTargetIds.filter((id) => id !== options.draggedNodeId);
  const boundedIndex =
    options.targetIndex === undefined
      ? withoutDragged.length
      : Math.max(0, Math.min(withoutDragged.length, options.targetIndex));
  const orderedNodeIds = [
    ...withoutDragged.slice(0, boundedIndex),
    options.draggedNodeId,
    ...withoutDragged.slice(boundedIndex),
  ];

  const sameLane = sourceLane?.slotId === options.targetSlotId;
  const sameOrder =
    sameLane &&
    orderedNodeIds.length === currentTargetIds.length &&
    orderedNodeIds.every((id, idx) => id === currentTargetIds[idx]);
  return {
    slotId: options.targetSlotId,
    orderedNodeIds,
    changed: !sameOrder,
  };
}

export function computeCardMoveStep(options: {
  lane: SwimlaneLane;
  nodeId: string;
  direction: 'left' | 'right';
}): { slotId: string | null; orderedNodeIds: string[]; changed: boolean } {
  const draggableIds = options.lane.cards
    .filter((card) => card.draggable)
    .map((card) => card.nodeId);
  const currentIndex = draggableIds.indexOf(options.nodeId);
  if (currentIndex < 0) {
    return { slotId: options.lane.slotId, orderedNodeIds: draggableIds, changed: false };
  }
  const nextIndex = options.direction === 'left' ? currentIndex - 1 : currentIndex + 1;
  if (nextIndex < 0 || nextIndex >= draggableIds.length) {
    return { slotId: options.lane.slotId, orderedNodeIds: draggableIds, changed: false };
  }
  const next = [...draggableIds];
  const [moved] = next.splice(currentIndex, 1);
  next.splice(nextIndex, 0, moved!);
  return { slotId: options.lane.slotId, orderedNodeIds: next, changed: true };
}
