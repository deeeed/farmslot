import {
  ancestorArtifactTreeKeysForPath,
  type ArtifactTreeFileType,
  type ArtifactTreeFolderNode,
  type ArtifactTreeItem,
  buildArtifactTree,
  collectExpandableArtifactTreeKeys,
  flattenArtifactTreeRows,
} from '@farmslot/protocol/artifact-tree';
import { colors } from '@farmslot/theme';

export type ArtifactTreeIconName =
  | 'image-outline'
  | 'videocam-outline'
  | 'document-text-outline'
  | 'code-slash-outline'
  | 'git-compare-outline'
  | 'terminal-outline'
  | 'document-outline';

export function artifactTreeTypeIcon(type: ArtifactTreeFileType): {
  name: ArtifactTreeIconName;
  color: string;
} {
  switch (type) {
    case 'image':
      return { name: 'image-outline', color: colors.accent };
    case 'video':
      return { name: 'videocam-outline', color: colors.accent };
    case 'markdown':
      return { name: 'document-text-outline', color: colors.statusOk };
    case 'json':
      return { name: 'code-slash-outline', color: '#38bdf8' };
    case 'diff':
      return { name: 'git-compare-outline', color: colors.statusWarn };
    case 'log':
      return { name: 'terminal-outline', color: colors.textSecondary };
    case 'other':
      return { name: 'document-outline', color: colors.textMuted };
  }
}

export function isArtifactTreeNodeOpen(
  toggled: ReadonlyMap<string, boolean>,
  key: string,
  soleChild: boolean,
  filtering: boolean,
): boolean {
  const explicit = toggled.get(key);
  if (explicit !== undefined) return explicit;
  return filtering || soleChild;
}

export function toggleArtifactTreeNode(
  toggled: ReadonlyMap<string, boolean>,
  key: string,
  currentlyOpen: boolean,
): Map<string, boolean> {
  const next = new Map(toggled);
  next.set(key, !currentlyOpen);
  return next;
}

export function setAllArtifactTreeNodes(
  toggled: ReadonlyMap<string, boolean>,
  keys: readonly string[],
  open: boolean,
): Map<string, boolean> {
  const next = new Map(toggled);
  for (const key of keys) next.set(key, open);
  return next;
}

export function revealArtifactTreePath<T extends ArtifactTreeItem>(
  toggled: Map<string, boolean>,
  root: ArtifactTreeFolderNode<T>,
  targetPath: string | null | undefined,
): Map<string, boolean> {
  if (!targetPath?.trim()) return toggled;
  const ancestors = ancestorArtifactTreeKeysForPath(root, targetPath);
  if (!ancestors.length) return toggled;
  let changed = false;
  for (const key of ancestors) {
    if (toggled.get(key) !== true) {
      changed = true;
      break;
    }
  }
  if (!changed) return toggled;
  const next = new Map(toggled);
  for (const key of ancestors) next.set(key, true);
  return next;
}

export function flattenCompanionArtifactTreeRows<T extends ArtifactTreeItem>({
  tree,
  toggled,
  filtering,
}: {
  tree: ArtifactTreeFolderNode<T>;
  toggled: ReadonlyMap<string, boolean>;
  filtering: boolean;
}) {
  return flattenArtifactTreeRows(tree, (key, soleChild) =>
    isArtifactTreeNodeOpen(toggled, key, soleChild, filtering),
  );
}

export function buildCompanionArtifactTreeState<T extends ArtifactTreeItem>({
  artifacts,
  query,
  types,
  toggled,
}: {
  artifacts: readonly T[];
  query: string;
  types: ReadonlySet<ArtifactTreeFileType>;
  toggled: ReadonlyMap<string, boolean>;
}) {
  const filtering = Boolean(query.trim()) || types.size > 0;
  const tree = buildArtifactTree(artifacts, { query, types });
  const rows = flattenCompanionArtifactTreeRows({ tree, toggled, filtering });
  const expandableKeys = collectExpandableArtifactTreeKeys(tree);
  return { tree, rows, expandableKeys, filtering };
}
