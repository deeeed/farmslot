// Which node New Chat shows as chosen, in its node buttons and in the workspace picker under them.
import type { NativeLaunchChoice } from '@farmslot/review-dispatch';

import {
  extractNativePickerNodes,
  findRedundantLocalReplacement,
  type NativeCatalogNode,
  type NativeNodeSelectionState,
  type NativePickerNode,
  type NativeUnavailableNode,
} from './native-workspace-picker-model.js';

export interface LaunchNodeSource {
  executionNodeId: string;
  choices: readonly NativeLaunchChoice[];
  catalogNodes: readonly NativeCatalogNode[];
  unavailableNodes: readonly NativeUnavailableNode[];
}

/**
 * The nodes to choose between: the picker's, then offline ones the catalog dropped with their
 * folders. `machines` is the global filter, empty for all.
 */
export function launchNodes(
  { choices, catalogNodes, unavailableNodes }: LaunchNodeSource,
  machines: readonly string[],
): NativePickerNode[] {
  // Without a choice the picker falls back to every node, filtered out or not.
  const nodes = choices.length
    ? extractNativePickerNodes(choices, catalogNodes, unavailableNodes)
    : [];
  const listed = new Set([...choices, ...catalogNodes].map((entry) => entry.executionNodeId));
  const gone = unavailableNodes.filter(
    ({ executionNodeId: id }) => !listed.has(id) && (!machines.length || machines.includes(id)),
  );
  return [...nodes, ...extractNativePickerNodes([], [], gone)];
}

/** The chosen node as listed: `local` is hidden while the same machine is listed by name. */
export function shownNodeId(source: LaunchNodeSource): string {
  const { executionNodeId, choices, catalogNodes, unavailableNodes } = source;
  if (executionNodeId !== 'local') return executionNodeId;
  const nodes = extractNativePickerNodes(choices, catalogNodes, unavailableNodes, {
    preserveNodeId: 'local',
  });
  return findRedundantLocalReplacement(nodes, choices) ?? executionNodeId;
}

/** The picker opens on the chosen node, or on all of them when that one cannot be used. */
export function openingNodeFilter(
  source: LaunchNodeSource,
  { availableNodes }: Pick<NativeNodeSelectionState, 'availableNodes'>,
): string {
  const usable = (id: string) => availableNodes.some((node) => node.id === id);
  return [source.executionNodeId, shownNodeId(source)].find(usable) ?? 'all';
}
