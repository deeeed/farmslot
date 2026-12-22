// Folders New Chat offers and starts in, from earlier launches and what each node reports.
import type { LaunchMemory, NativeSessionInfo, RecentLaunchFolder } from '@farmslot/protocol';
import type { NativeLaunchChoice } from '@farmslot/review-dispatch';

import {
  expandCustomFolderPath,
  type NativeCatalogNode,
  type NativePickerNode,
  normalizePath,
  pathBasename,
} from './native-workspace-picker-model.js';

export interface CustomFolderRootSuggestion {
  path: string;
  label: string;
  kind: 'home' | 'root' | 'recent';
}

function parentDirectory(path: string): string | null {
  const normalized = normalizePath(path);
  const slash = normalized.lastIndexOf('/');
  if (slash <= 0) return null;
  return normalized.slice(0, slash);
}

export function suggestCustomFolderRoots(
  choices: readonly NativeLaunchChoice[],
  nodes: readonly NativePickerNode[],
  sessions: readonly Pick<NativeSessionInfo, 'cwd' | 'executionNodeId'>[],
  targetNodeId: string,
  /** Folders of earlier launches, the ones to offer on this node first. */
  remembered: readonly RecentLaunchFolder[] = [],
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

  // The same folders, in the same order, that CLI Terminal offers.
  for (const { path } of remembered) {
    const { path: expanded } = expandCustomFolderPath(path, node?.homeDirectory ?? '');
    if (expanded) add(expanded, pathBasename(expanded), 'recent');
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

/** Turns the catalog's `local` into the machine's name; other ids already are one. */
export type NodeName = (nodeId: string) => string;

/** The catalog's id for the machine `nodeId` names, which chat may know as `local`. */
export function matchCatalogNode(
  choices: readonly NativeLaunchChoice[],
  nodeId: string,
  nameOf: NodeName,
): string | undefined {
  const ids = choices
    .filter((choice) => !choice.unavailableReason)
    .map((choice) => choice.executionNodeId);
  return ids.find((id) => id === nodeId) ?? ids.find((id) => nameOf(id) === nameOf(nodeId));
}

/**
 * Where a new chat starts: on `requestedNodeId`, else on the last machine used while it is
 * available, in the folder last used there. Undefined without either.
 */
export function rememberedLaunch(
  memory: LaunchMemory,
  choices: readonly NativeLaunchChoice[],
  nodes: readonly NativeCatalogNode[],
  requestedNodeId: string,
  nameOf: NodeName,
): { choice: NativeLaunchChoice; cwd: string } | undefined {
  const nodeId = matchCatalogNode(choices, requestedNodeId || memory.lastNodeId, nameOf);
  if (!nodeId) return undefined;
  const onNode = choices.filter(
    (choice) => choice.executionNodeId === nodeId && !choice.unavailableReason,
  );
  const node = nodes.find((entry) => entry.executionNodeId === nodeId);
  const custom = onNode.find((choice) => choice.kind === 'custom');
  for (const folder of memory.recentFolders) {
    if (folder.nodeId !== nameOf(nodeId)) continue;
    const { path: cwd } = expandCustomFolderPath(folder.path, node?.homeDirectory ?? '');
    if (!cwd) continue;
    const workspace = onNode.find((choice) => choice.kind === 'workspace' && choice.cwd === cwd);
    if (workspace) return { choice: workspace, cwd };
    if (custom) return { choice: custom, cwd };
  }
  const first = onNode[0];
  return first && { choice: first, cwd: first.cwd };
}
