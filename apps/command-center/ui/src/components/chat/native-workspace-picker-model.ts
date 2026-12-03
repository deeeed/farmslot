import type {
  NativeSessionCatalogResult,
  NativeSessionInfo,
  NativeSessionListResult,
} from '@farmslot/protocol';
import type { NativeLaunchChoice } from '@farmslot/review-dispatch';

export type NativeCatalogNode = NonNullable<NativeSessionCatalogResult['executionNodes']>[number];
export type NativeUnavailableNode = NonNullable<
  NativeSessionListResult['unavailableExecutionNodes']
>[number];

export interface NativePickerNode {
  id: string;
  label: string;
  homeDirectory: string;
  workspaceCount: number;
  available: boolean;
  unavailableReason: string | null;
  customAllowed: boolean;
  customUnavailableReason: string | null;
}

export interface NativeNodeFilterPill {
  id: string;
  label: string;
  count: number;
  available: boolean;
  unavailableReason: string | null;
}

export interface NativeWorkspaceEmptyState {
  kind: 'node-unavailable' | 'all-nodes-unavailable' | 'no-matches';
  message: string;
  showCustomFolderAction: boolean;
  nodeReasons?: Array<{ id: string; label: string; reason: string }>;
}

export interface NativeNodeSelectionState {
  nodes: NativePickerNode[];
  availableNodes: NativePickerNode[];
  /** True only when 2+ nodes are available (or 2+ nodes exist when none are available). */
  showNodePills: boolean;
  /** True when the Custom Folder tab should show node selector pills. */
  showCustomNodePills: boolean;
  /** Set when exactly 1 available node exists (or 1 total node), skipping the node picker. */
  autoSelectedNodeId: string | null;
  /** Active filter id ('all' or a node id) applied to workspace rows. */
  effectiveNodeFilter: string;
  /** Node pills shown at top of workspace picker when multi-node. */
  filterPills: NativeNodeFilterPill[];
  /** Target node used by the Custom Folder tab. */
  customTargetNodeId: string;
}

export interface NativeWorkspaceGroup {
  name: string;
  choices: NativeLaunchChoice[];
}

export interface CustomFolderRootSuggestion {
  path: string;
  label: string;
  kind: 'home' | 'root' | 'recent';
}

export interface CustomFolderValidationResult {
  ok: boolean;
  executionNodeId: string;
  cwd: string;
  key: string;
  error?: string;
}

export interface WorkspaceTriggerSummary {
  title: string;
  subtitle: string;
  badge?: string;
  badgeTone?: 'default' | 'accent' | 'warn' | 'fail';
  isPlaceholder: boolean;
}

function normalizePath(path: string): string {
  const trimmed = path.trim();
  if (trimmed.length > 1 && trimmed.endsWith('/')) {
    return trimmed.slice(0, -1);
  }
  return trimmed;
}

function parentDirectory(path: string): string | null {
  const normalized = normalizePath(path);
  const slash = normalized.lastIndexOf('/');
  if (slash <= 0) return null;
  return normalized.slice(0, slash);
}

function pathBasename(path: string): string {
  const normalized = normalizePath(path);
  if (normalized === '/') return '/';
  const slash = normalized.lastIndexOf('/');
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

export function looksLikeDirectoryPath(query: string): boolean {
  const trimmed = query.trim();
  return trimmed.startsWith('/') || trimmed === '~' || trimmed.startsWith('~/');
}

export function expandCustomFolderPath(
  rawPath: string,
  homeDirectory: string,
): { path: string; error?: string } {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { path: '', error: 'Enter a folder path to start a session there.' };
  }
  if (trimmed === '~' || trimmed.startsWith('~/')) {
    const home = normalizePath(homeDirectory);
    if (!home) {
      return {
        path: '',
        error: 'Home directory is unknown for this node; enter an absolute folder path.',
      };
    }
    if (trimmed === '~') {
      return { path: home };
    }
    const rest = trimmed.slice(2).replace(/^\/+/, '');
    if (!rest) {
      return { path: home };
    }
    const joined = home === '/' ? `/${rest}` : `${home}/${rest}`;
    return { path: normalizePath(joined) };
  }
  if (!/^(?:\/|[A-Za-z]:[\\/])/.test(trimmed)) {
    return { path: '', error: 'Enter an absolute folder path (starting with / or ~/).' };
  }
  return { path: normalizePath(trimmed) };
}

function slotWorkspaceSignatureSet(
  choices: readonly NativeLaunchChoice[],
  nodeId: string,
): Set<string> {
  const signatures = new Set<string>();
  for (const choice of choices) {
    if (choice.kind !== 'workspace' || choice.executionNodeId !== nodeId || !choice.slotId) {
      continue;
    }
    signatures.add(`${choice.slotId}\0${normalizePath(choice.cwd)}`);
  }
  return signatures;
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

export function findRedundantLocalReplacement(
  nodes: readonly NativePickerNode[],
  choices: readonly NativeLaunchChoice[],
): string | null {
  const localNode = nodes.find((node) => node.id === 'local');
  if (!localNode || !localNode.available) return null;
  const localSlots = slotWorkspaceSignatureSet(choices, 'local');
  if (localSlots.size === 0) return null;
  const localHome = localNode.homeDirectory ? normalizePath(localNode.homeDirectory) : '';
  const match = nodes.find((candidate) => {
    if (candidate.id === 'local' || !candidate.available) return false;
    const candidateHome = candidate.homeDirectory ? normalizePath(candidate.homeDirectory) : '';
    if (localHome && candidateHome && localHome !== candidateHome) return false;
    return sameStringSet(localSlots, slotWorkspaceSignatureSet(choices, candidate.id));
  });
  return match?.id ?? null;
}

function buildRawNativePickerNodes(
  choices: readonly NativeLaunchChoice[],
  catalogNodes: readonly NativeCatalogNode[] = [],
  unavailableNodes: readonly NativeUnavailableNode[] = [],
): NativePickerNode[] {
  const unavailableById = new Map(unavailableNodes.map((node) => [node.executionNodeId, node]));
  const catalogById = new Map(catalogNodes.map((node) => [node.executionNodeId, node]));
  const ids = new Set<string>();
  if (choices.length > 0) {
    // Respect global filters already applied to launchChoices: only surface nodes present in choices.
    for (const choice of choices) ids.add(choice.executionNodeId);
  } else {
    for (const node of catalogNodes) ids.add(node.executionNodeId);
    for (const node of unavailableNodes) ids.add(node.executionNodeId);
  }

  const nodes: NativePickerNode[] = [];
  for (const id of ids) {
    const catalogNode = catalogById.get(id);
    const customChoice = choices.find(
      (choice) => choice.kind === 'custom' && choice.executionNodeId === id,
    );
    const workspaceCount = choices.filter(
      (choice) => choice.kind === 'workspace' && choice.executionNodeId === id,
    ).length;
    const catalogReason = catalogNode?.unavailableReason?.trim() || null;
    const listReason = unavailableById.get(id)?.message?.trim() || null;
    const nodeUnavailableReason =
      catalogReason ?? listReason ?? (unavailableById.has(id) ? 'Node unavailable' : null);
    const customUnavailableReason =
      nodeUnavailableReason ??
      (!customChoice
        ? 'Custom folders are unavailable on this node.'
        : customChoice.unavailableReason?.trim() || null);
    nodes.push({
      id,
      label: catalogNode?.label || id,
      homeDirectory: catalogNode?.homeDirectory || customChoice?.cwd || '',
      workspaceCount,
      available: nodeUnavailableReason === null,
      unavailableReason: nodeUnavailableReason,
      customAllowed: Boolean(customChoice) && customUnavailableReason === null,
      customUnavailableReason,
    });
  }
  return nodes;
}

export function extractNativePickerNodes(
  choices: readonly NativeLaunchChoice[],
  catalogNodes: readonly NativeCatalogNode[] = [],
  unavailableNodes: readonly NativeUnavailableNode[] = [],
  options: { preserveNodeId?: string } = {},
): NativePickerNode[] {
  const nodes = buildRawNativePickerNodes(choices, catalogNodes, unavailableNodes);
  const preserveLocal = options.preserveNodeId === 'local';
  const dedupedNodes =
    !preserveLocal && findRedundantLocalReplacement(nodes, choices) !== null
      ? nodes.filter((node) => node.id !== 'local')
      : nodes;

  dedupedNodes.sort((a, b) => {
    if (a.available !== b.available) return a.available ? -1 : 1;
    return a.label.localeCompare(b.label);
  });
  return dedupedNodes;
}

export function resolveNativeNodeSelectionState(
  nodes: readonly NativePickerNode[],
  options: {
    requestedNodeFilter?: string;
    requestedCustomNodeId?: string;
    currentExecutionNodeId?: string;
  } = {},
): NativeNodeSelectionState {
  const availableNodes = nodes.filter((node) => node.available);
  const totalWorkspaces = nodes.reduce((sum, node) => sum + node.workspaceCount, 0);
  const explicitCustomNodeId = options.requestedCustomNodeId?.trim() || '';
  const explicitCustomNode = explicitCustomNodeId
    ? nodes.find((node) => node.id === explicitCustomNodeId)
    : undefined;
  const explicitCustomUnavailable =
    Boolean(explicitCustomNodeId) &&
    (!explicitCustomNode || !explicitCustomNode.available || !explicitCustomNode.customAllowed);

  // Single-node smart default: skip node picker completely when exactly 1 node is available.
  if (availableNodes.length === 1) {
    const single = availableNodes[0];
    // Preserve an explicitly bound custom-folder node even if it went offline while editing.
    const customTargetNodeId = explicitCustomNodeId || single.id;
    return {
      nodes: [...nodes],
      availableNodes,
      showNodePills: false,
      showCustomNodePills: explicitCustomUnavailable && nodes.length >= 2,
      autoSelectedNodeId: single.id,
      effectiveNodeFilter: single.id,
      filterPills: [],
      customTargetNodeId,
    };
  }

  // Multi-node: display All + per-node filter pills for 1-click workspace filtering.
  if (availableNodes.length >= 2) {
    const requestedFilter = options.requestedNodeFilter ?? 'all';
    const filterValid =
      requestedFilter === 'all' || nodes.some((node) => node.id === requestedFilter);
    const effectiveNodeFilter = filterValid ? requestedFilter : 'all';

    const pillCandidates: NativeNodeFilterPill[] = [
      {
        id: 'all',
        label: 'All',
        count: totalWorkspaces,
        available: true,
        unavailableReason: null,
      },
      ...nodes.map((node) => ({
        id: node.id,
        label: node.label,
        count: node.workspaceCount,
        available: node.available,
        unavailableReason: node.unavailableReason,
      })),
    ];

    const eligibleCustomIds = new Set(
      availableNodes.filter((node) => node.customAllowed).map((node) => node.id),
    );
    const availableIdSet = new Set(availableNodes.map((node) => node.id));
    const inferredCustomTargetNodeId =
      (effectiveNodeFilter !== 'all' && eligibleCustomIds.has(effectiveNodeFilter)
        ? effectiveNodeFilter
        : null) ??
      (effectiveNodeFilter !== 'all' && availableIdSet.has(effectiveNodeFilter)
        ? effectiveNodeFilter
        : null) ??
      (options.currentExecutionNodeId && eligibleCustomIds.has(options.currentExecutionNodeId)
        ? options.currentExecutionNodeId
        : null) ??
      availableNodes.find((node) => node.customAllowed)?.id ??
      availableNodes[0].id;

    // Keep an explicitly chosen custom node bound even if it goes offline while open.
    const customTargetNodeId = explicitCustomNodeId || inferredCustomTargetNodeId;

    return {
      nodes: [...nodes],
      availableNodes,
      showNodePills: true,
      showCustomNodePills: true,
      autoSelectedNodeId: null,
      effectiveNodeFilter,
      filterPills: pillCandidates,
      customTargetNodeId,
    };
  }

  // Zero available nodes (all offline or empty catalog): surface nodes cleanly without crashing.
  const showNodePills = nodes.length >= 2;
  const autoSelectedNodeId = nodes.length === 1 ? nodes[0].id : null;
  const requestedFilter = options.requestedNodeFilter ?? 'all';
  const effectiveNodeFilter =
    autoSelectedNodeId ??
    (requestedFilter === 'all' || nodes.some((node) => node.id === requestedFilter)
      ? requestedFilter
      : 'all');

  const filterPills: NativeNodeFilterPill[] = showNodePills
    ? [
        {
          id: 'all',
          label: 'All',
          count: totalWorkspaces,
          available: false,
          unavailableReason: 'All execution nodes are unavailable.',
        },
        ...nodes.map((node) => ({
          id: node.id,
          label: node.label,
          count: node.workspaceCount,
          available: false,
          unavailableReason: node.unavailableReason,
        })),
      ]
    : [];

  return {
    nodes: [...nodes],
    availableNodes: [],
    showNodePills,
    showCustomNodePills: showNodePills,
    autoSelectedNodeId,
    effectiveNodeFilter,
    filterPills,
    customTargetNodeId:
      explicitCustomNodeId || options.currentExecutionNodeId || nodes[0]?.id || '',
  };
}

export function resolveWorkspaceEmptyState(
  nodeState: NativeNodeSelectionState,
): NativeWorkspaceEmptyState {
  const selectedNode =
    nodeState.effectiveNodeFilter !== 'all'
      ? nodeState.nodes.find((node) => node.id === nodeState.effectiveNodeFilter)
      : undefined;
  if (selectedNode && !selectedNode.available) {
    const reason = selectedNode.unavailableReason ?? 'Execution node is unavailable.';
    return {
      kind: 'node-unavailable',
      message: `${selectedNode.label} is unavailable: ${reason}`,
      showCustomFolderAction: false,
    };
  }
  if (nodeState.nodes.length > 0 && nodeState.availableNodes.length === 0) {
    return {
      kind: 'all-nodes-unavailable',
      message: 'All execution nodes are unavailable.',
      showCustomFolderAction: false,
      nodeReasons: nodeState.nodes.map((node) => ({
        id: node.id,
        label: node.label,
        reason: node.unavailableReason ?? 'Execution node is unavailable.',
      })),
    };
  }
  const customTargetNode = nodeState.nodes.find((node) => node.id === nodeState.customTargetNodeId);
  return {
    kind: 'no-matches',
    message: 'No matching workspaces found.',
    showCustomFolderAction: Boolean(customTargetNode?.available && customTargetNode?.customAllowed),
  };
}

export function filterWorkspaceChoices(
  choices: readonly NativeLaunchChoice[],
  nodeState: NativeNodeSelectionState,
  query = '',
): NativeLaunchChoice[] {
  const needle = query.trim().toLowerCase();
  const visibleNodeIds = new Set(nodeState.nodes.map((node) => node.id));
  const workspaces = choices.filter((choice) => choice.kind === 'workspace');
  return workspaces.filter((choice) => {
    if (visibleNodeIds.size > 0 && !visibleNodeIds.has(choice.executionNodeId)) {
      return false;
    }
    if (nodeState.showNodePills) {
      if (
        nodeState.effectiveNodeFilter !== 'all' &&
        choice.executionNodeId !== nodeState.effectiveNodeFilter
      ) {
        return false;
      }
    } else if (nodeState.autoSelectedNodeId) {
      if (choice.executionNodeId !== nodeState.autoSelectedNodeId) {
        return false;
      }
    }
    if (!needle) return true;
    const haystack = [
      choice.label,
      choice.cwd,
      choice.project,
      choice.slotId,
      choice.executionNodeId,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return haystack.includes(needle);
  });
}

export function groupWorkspaceChoices(
  choices: readonly NativeLaunchChoice[],
): NativeWorkspaceGroup[] {
  const groups: NativeWorkspaceGroup[] = [];
  const byName = new Map<string, NativeWorkspaceGroup>();
  for (const choice of choices) {
    const name = choice.project?.trim() || 'Workspaces';
    let group = byName.get(name);
    if (!group) {
      group = { name, choices: [] };
      byName.set(name, group);
      groups.push(group);
    }
    group.choices.push(choice);
  }
  return groups;
}

export function suggestCustomFolderRoots(
  choices: readonly NativeLaunchChoice[],
  nodes: readonly NativePickerNode[],
  sessions: readonly Pick<NativeSessionInfo, 'cwd' | 'executionNodeId'>[],
  targetNodeId: string,
): CustomFolderRootSuggestion[] {
  if (!targetNodeId) return [];
  const seen = new Set<string>();
  const suggestions: CustomFolderRootSuggestion[] = [];
  const add = (rawPath: string, label: string, kind: CustomFolderRootSuggestion['kind']) => {
    const path = normalizePath(rawPath);
    if (!path || seen.has(path)) return;
    seen.add(path);
    suggestions.push({ path, label, kind });
  };

  const node = nodes.find((entry) => entry.id === targetNodeId);
  if (node?.homeDirectory) {
    add(node.homeDirectory, 'Home', 'home');
  }

  // Known project parent roots derived from workspace slots on this node.
  const parentCounts = new Map<string, number>();
  for (const choice of choices) {
    if (choice.kind !== 'workspace' || choice.executionNodeId !== targetNodeId) continue;
    const parent = parentDirectory(choice.cwd);
    if (parent && parent !== node?.homeDirectory) {
      parentCounts.set(parent, (parentCounts.get(parent) ?? 0) + 1);
    }
  }
  const rankedParents = [...parentCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3);
  for (const [parent] of rankedParents) {
    add(parent, pathBasename(parent), 'root');
  }

  // Recent session working directories on this node.
  let recentCount = 0;
  for (const session of sessions) {
    if (recentCount >= 4) break;
    if ((session.executionNodeId ?? 'local') !== targetNodeId || !session.cwd) continue;
    const normalized = normalizePath(session.cwd);
    if (seen.has(normalized)) continue;
    add(normalized, pathBasename(normalized), 'recent');
    recentCount += 1;
  }

  return suggestions;
}

export function validateCustomFolderSelection(
  path: string,
  targetNodeId: string,
  nodes: readonly NativePickerNode[],
): CustomFolderValidationResult {
  const trimmed = path.trim();
  const node = nodes.find((entry) => entry.id === targetNodeId);
  if (!targetNodeId || !node) {
    return {
      ok: false,
      executionNodeId: targetNodeId,
      cwd: trimmed,
      key: targetNodeId ? `custom:${targetNodeId}` : '',
      error: targetNodeId
        ? `${targetNodeId} is no longer available. Choose another node.`
        : 'No execution node available for a custom folder.',
    };
  }
  if (!node.available || !node.customAllowed) {
    return {
      ok: false,
      executionNodeId: targetNodeId,
      cwd: trimmed,
      key: `custom:${targetNodeId}`,
      error:
        node.customUnavailableReason ?? node.unavailableReason ?? `${node.label} is unavailable.`,
    };
  }
  const expanded = expandCustomFolderPath(trimmed, node.homeDirectory);
  if (expanded.error || !expanded.path) {
    return {
      ok: false,
      executionNodeId: targetNodeId,
      cwd: '',
      key: `custom:${targetNodeId}`,
      error: expanded.error ?? 'Enter a folder path to start a session there.',
    };
  }
  return {
    ok: true,
    executionNodeId: targetNodeId,
    cwd: expanded.path,
    key: `custom:${targetNodeId}`,
  };
}

export function formatWorkspaceTriggerSummary(
  choices: readonly NativeLaunchChoice[],
  nodeState: NativeNodeSelectionState,
  selection: {
    value: string;
    executionNodeId: string;
    cwd: string;
    customCwd: boolean;
  },
): WorkspaceTriggerSummary {
  const currentNode = nodeState.nodes.find((node) => node.id === selection.executionNodeId);
  if (currentNode && !currentNode.available) {
    return {
      title: `${currentNode.label} · Unavailable`,
      subtitle: currentNode.unavailableReason ?? 'Execution node is offline',
      badge: 'Unavailable',
      badgeTone: 'fail',
      isPlaceholder: false,
    };
  }
  if (selection.customCwd) {
    const title = selection.cwd ? pathBasename(selection.cwd) : 'Custom folder';
    const subtitle = selection.cwd || currentNode?.homeDirectory || 'Choose a folder path';
    return {
      title: `Custom · ${title}`,
      subtitle,
      badge: nodeState.showNodePills ? (currentNode?.label ?? selection.executionNodeId) : 'Folder',
      badgeTone: 'accent',
      isPlaceholder: false,
    };
  }
  const matched = choices.find(
    (choice) =>
      choice.key === selection.value ||
      (choice.kind === 'workspace' &&
        choice.executionNodeId === selection.executionNodeId &&
        choice.cwd === selection.cwd),
  );
  if (matched) {
    return {
      title: matched.label,
      subtitle: matched.cwd,
      badge: matched.unavailableReason
        ? 'Unavailable'
        : nodeState.showNodePills
          ? matched.executionNodeId
          : (matched.project ?? undefined),
      badgeTone: matched.unavailableReason ? 'fail' : 'default',
      isPlaceholder: false,
    };
  }
  return {
    title: 'Choose workspace or folder',
    subtitle: nodeState.showNodePills
      ? `${nodeState.availableNodes.length} nodes connected`
      : (nodeState.availableNodes[0]?.label ?? 'Select where to run'),
    isPlaceholder: true,
  };
}
