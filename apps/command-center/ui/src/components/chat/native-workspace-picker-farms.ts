// Farm-first view of the workspace picker: Farm pills, live slot occupancy and the auto-pick.
// Pure functions over state Command Center already holds; nothing here asks the gateway.
import {
  type ActiveSlotItem,
  buildSlotMultiplexerSummary,
  type NativeSessionInfo,
  nativeSessionSearchState,
  type RunListRow,
  type SlotStatus,
} from '@farmslot/protocol';
import type { NativeLaunchChoice } from '@farmslot/review-dispatch';

import {
  filterWorkspaceChoices,
  findRedundantLocalReplacement,
  type NativeNodeFilterPill,
  type NativeNodeSelectionState,
  type NativePickerNode,
} from './native-workspace-picker-model.js';

export const ALL_FARMS = 'all';

export interface NativeFarmFilterPill {
  id: string;
  label: string;
  count: number;
}

/** Cheapest to most disruptive to start in: auto-pick takes the first kind any slot offers. */
const OCCUPANCY_KINDS = ['idle', 'unknown', 'chats', 'reserved', 'busy', 'disabled'] as const;
export type SlotOccupancyKind = (typeof OCCUPANCY_KINDS)[number];

export interface SlotOccupancy {
  kind: SlotOccupancyKind;
  activeSessions: number;
  /** Active sessions on the whole execution node, which breaks ties between equal slots. */
  nodeSessions: number;
  /** What holds the slot, e.g. `run active` or `1 active chat`. */
  reason: string;
}

export interface SlotPick {
  choice: NativeLaunchChoice;
  occupancy: SlotOccupancy;
}

export type PickerSession = Pick<NativeSessionInfo, 'cwd' | 'executionNodeId'> &
  Partial<Pick<NativeSessionInfo, 'state'>>;

export interface SlotOccupancyInput {
  choices: readonly NativeLaunchChoice[];
  sessions: readonly PickerSession[];
  /** Undefined until the fleet has loaded; its slots have no known status, so none is idle. */
  slots?: readonly SlotStatus[];
  runs?: readonly RunListRow[];
  /** Every node the choices name, `local` included, to count its sessions on the node it is. */
  nodes: readonly NativePickerNode[];
}

function farmOf(choice: NativeLaunchChoice): string {
  return choice.project?.trim() ?? '';
}

export function filterChoicesByFarm(
  choices: readonly NativeLaunchChoice[],
  farm: string,
): NativeLaunchChoice[] {
  return farm === ALL_FARMS ? [...choices] : choices.filter((choice) => farmOf(choice) === farm);
}

/**
 * Pills for every farm on the chosen node, counted there. A selected farm keeps its pill at 0, so
 * the filter that empties the list stays visible. None when there is only one farm to choose.
 */
export function extractNativeFarmPills(
  choices: readonly NativeLaunchChoice[],
  { nodeFilter = 'all', farm = ALL_FARMS }: { nodeFilter?: string; farm?: string } = {},
): NativeFarmFilterPill[] {
  const counts = new Map<string, number>();
  let total = 0;
  for (const choice of choices) {
    if (choice.kind !== 'workspace') continue;
    const onNode = nodeFilter === 'all' || choice.executionNodeId === nodeFilter ? 1 : 0;
    total += onNode;
    const name = farmOf(choice);
    if (name) counts.set(name, (counts.get(name) ?? 0) + onNode);
  }
  if (counts.size < 2) return [];
  return [
    { id: ALL_FARMS, label: 'All farms', count: total },
    ...[...counts]
      .filter(([name, count]) => count > 0 || name === farm)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, count]) => ({ id: name, label: name, count })),
  ];
}

/** Node pills recounted for the selected farm, so both filters describe the same list. */
export function countNodePillsForFarm(
  pills: readonly NativeNodeFilterPill[],
  choices: readonly NativeLaunchChoice[],
  farm: string,
): NativeNodeFilterPill[] {
  if (farm === ALL_FARMS) return [...pills];
  const inFarm = choices.filter((choice) => choice.kind === 'workspace' && farmOf(choice) === farm);
  return pills.map((pill) => ({
    ...pill,
    count: inFarm.filter((choice) => pill.id === 'all' || choice.executionNodeId === pill.id)
      .length,
  }));
}

function workspaceKey(nodeId: string, cwd: string): string {
  return JSON.stringify([nodeId, cwd.trim().replace(/(?<=.)\/+$/, '')]);
}

type SlotHold = Pick<SlotOccupancy, 'kind' | 'reason'>;

function slotHold(slot: SlotStatus, active: ActiveSlotItem | undefined): SlotHold {
  if (slot.enabled === false || slot.lifecycle === 'disabled' || slot.missingFromPool)
    return { kind: 'disabled', reason: 'slot disabled' };
  if (active && slot.lifecycle === 'held') return { kind: 'reserved', reason: 'held for a PR' };
  if (active) return { kind: 'busy', reason: active.runId ? 'run active' : 'slot busy' };
  if (slot.manualReservation || slot.lifecycle === 'manual')
    return { kind: 'reserved', reason: 'in manual use' };
  return { kind: 'idle', reason: 'idle' };
}

/** What the fleet and its runs say of each slot, before counting chats. */
function slotHolds(
  slots: readonly SlotStatus[],
  runs: readonly RunListRow[],
): Map<string, SlotHold> {
  const { activeSlots } = buildSlotMultiplexerSummary({ slots, runs, queueItems: [] });
  const active = new Map(activeSlots.items.map((item) => [item.slotId, item]));
  return new Map(slots.map((slot) => [slot.slot, slotHold(slot, active.get(slot.slot))]));
}

/** Occupancy of every slot workspace by choice key, in one pass over sessions, slots and runs. */
export function buildSlotOccupancy(input: SlotOccupancyInput): Map<string, SlotOccupancy> {
  // The gateway's own machine can be listed twice, as `local` and by name. Sessions recorded under
  // either id are on the same checkout.
  const localName = findRedundantLocalReplacement(input.nodes, input.choices);
  const nodeOf = (id: string | undefined) => (!id || id === 'local' ? (localName ?? 'local') : id);

  const byWorkspace = new Map<string, number>();
  const byNode = new Map<string, number>();
  for (const session of input.sessions) {
    if (nativeSessionSearchState(session.state) !== 'active') continue;
    const node = nodeOf(session.executionNodeId);
    const key = workspaceKey(node, session.cwd);
    byWorkspace.set(key, (byWorkspace.get(key) ?? 0) + 1);
    byNode.set(node, (byNode.get(node) ?? 0) + 1);
  }

  const holds = slotHolds(input.slots ?? [], input.runs ?? []);
  const occupancy = new Map<string, SlotOccupancy>();
  for (const choice of input.choices) {
    if (choice.kind !== 'workspace' || !choice.slotId) continue;
    const node = nodeOf(choice.executionNodeId);
    const activeSessions = byWorkspace.get(workspaceKey(node, choice.cwd)) ?? 0;
    const hold: SlotHold = holds.get(choice.slotId) ?? {
      kind: 'unknown',
      reason: 'status unknown',
    };
    const chatsOnly = activeSessions > 0 && (hold.kind === 'idle' || hold.kind === 'unknown');
    const held: SlotHold = chatsOnly
      ? {
          kind: 'chats',
          reason: `${activeSessions} active chat${activeSessions === 1 ? '' : 's'}`,
        }
      : hold;
    occupancy.set(choice.key, { ...held, activeSessions, nodeSessions: byNode.get(node) ?? 0 });
  }
  return occupancy;
}

/**
 * The slot to start in for a farm: an idle one when there is one, otherwise the least busy, with
 * its reason. Ties go to the fewest sessions in the slot, then on the node, then slot order.
 */
export function pickBestSlotForFarm(
  choices: readonly NativeLaunchChoice[],
  occupancy: ReadonlyMap<string, SlotOccupancy>,
  farm: string,
  nodeFilter = 'all',
): SlotPick | null {
  const picks = choices.flatMap((choice): SlotPick[] => {
    const slot = occupancy.get(choice.key);
    const eligible =
      slot &&
      choice.kind === 'workspace' &&
      !choice.unavailableReason &&
      farmOf(choice) === farm &&
      (nodeFilter === 'all' || choice.executionNodeId === nodeFilter);
    return eligible ? [{ choice, occupancy: slot }] : [];
  });
  picks.sort(
    (a, b) =>
      OCCUPANCY_KINDS.indexOf(a.occupancy.kind) - OCCUPANCY_KINDS.indexOf(b.occupancy.kind) ||
      a.occupancy.activeSessions - b.occupancy.activeSessions ||
      a.occupancy.nodeSessions - b.occupancy.nodeSessions ||
      a.choice.label.localeCompare(b.choice.label, 'en', { numeric: true }) ||
      a.choice.key.localeCompare(b.choice.key, 'en'),
  );
  return picks[0] ?? null;
}

export function autoPickTitle({ occupancy }: SlotPick): string {
  if (occupancy.kind === 'idle') return 'Auto-pick idle slot';
  if (occupancy.kind === 'unknown') return 'Auto-pick slot';
  return 'Auto-pick least busy slot';
}

/** The farm a search names: exactly, or as the only farm whose name contains it. */
function farmNamedBy(farms: readonly string[], query: string): string | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return null;
  const exact = farms.find((farm) => farm.toLowerCase() === needle);
  if (exact) return exact;
  const partial = farms.filter((farm) => farm.toLowerCase().includes(needle));
  return partial.length === 1 ? partial[0] : null;
}

export interface FarmWorkspaceView {
  farm: string;
  farmPills: NativeFarmFilterPill[];
  nodePills: NativeNodeFilterPill[];
  workspaces: NativeLaunchChoice[];
  occupancy: Map<string, SlotOccupancy>;
  /** The farm auto-pick stands for, and its slot; null when no single farm is meant. */
  autoPick: (SlotPick & { farm: string }) | null;
  /** True unless the search narrows to particular slots, where Enter should take the match. */
  autoPickFirst: boolean;
}

/** Everything the Workspaces tab lists for the current farm, node and search. */
export function buildFarmWorkspaceView(
  input: Omit<SlotOccupancyInput, 'nodes'> & {
    nodeState: NativeNodeSelectionState;
    allNodes: readonly NativePickerNode[];
    farmFilter: string;
    query: string;
    isUnavailable: (choice: NativeLaunchChoice) => boolean;
  },
): FarmWorkspaceView {
  const { choices, nodeState, query } = input;
  const listed = filterWorkspaceChoices(choices, { ...nodeState, effectiveNodeFilter: 'all' });
  const farm = listed.some((choice) => farmOf(choice) === input.farmFilter)
    ? input.farmFilter
    : ALL_FARMS;
  const workspaces = filterChoicesByFarm(filterWorkspaceChoices(choices, nodeState, query), farm);
  const occupancy = buildSlotOccupancy({ ...input, nodes: input.allNodes });

  const onNode = filterWorkspaceChoices(choices, nodeState);
  const farms = [...new Set(onNode.map(farmOf).filter(Boolean))];
  const target =
    farm !== ALL_FARMS ? farm : farms.length === 1 ? farms[0] : farmNamedBy(farms, query);
  const pick =
    target &&
    pickBestSlotForFarm(
      workspaces.filter((choice) => !input.isUnavailable(choice)),
      occupancy,
      target,
    );
  return {
    farm,
    farmPills: extractNativeFarmPills(listed, { nodeFilter: nodeState.effectiveNodeFilter, farm }),
    nodePills: countNodePillsForFarm(nodeState.filterPills, listed, farm),
    workspaces,
    occupancy,
    autoPick: pick && target ? { ...pick, farm: target } : null,
    autoPickFirst: Boolean(target?.toLowerCase().includes(query.trim().toLowerCase())),
  };
}
