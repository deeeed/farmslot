/**
 * Shared pure model for collapsible changed-file directory trees across Command Center
 * (`native-workspace`, `git-changes`, and `branch-changed-files`).
 */

export interface ChangeTreeItem {
  path: string;
  additions?: number;
  deletions?: number;
  commentCount?: number;
}

export interface ChangeTreeFileNode<T extends ChangeTreeItem = ChangeTreeItem> {
  type: 'file';
  name: string;
  path: string;
  count: 1;
  additions: number;
  deletions: number;
  commentCount: number;
  hasStats: boolean;
  item: T;
}

export interface ChangeTreeDirNode<T extends ChangeTreeItem = ChangeTreeItem> {
  type: 'dir';
  name: string;
  path: string;
  count: number;
  directFileCount: number;
  additions: number;
  deletions: number;
  commentCount: number;
  children: ChangeTreeNode<T>[];
}

export type ChangeTreeNode<T extends ChangeTreeItem = ChangeTreeItem> =
  | ChangeTreeDirNode<T>
  | ChangeTreeFileNode<T>;

export interface BuildChangeTreeOptions {
  /** Collapse single-child directory chains (e.g. `a/b/c`) into one folder row. */
  compact?: boolean;
}

interface MutableChangeDir<T extends ChangeTreeItem> {
  name: string;
  path: string;
  dirs: Map<string, MutableChangeDir<T>>;
  files: ChangeTreeFileNode<T>[];
}

function finalizeDirNode<T extends ChangeTreeItem>(
  dir: MutableChangeDir<T>,
  compact: boolean,
): ChangeTreeDirNode<T> {
  let current = dir;
  let name = dir.name;
  let path = dir.path;
  if (compact) {
    while (current.files.length === 0 && current.dirs.size === 1) {
      const onlyChild = current.dirs.values().next().value;
      if (!onlyChild) break;
      name = `${name}/${onlyChild.name}`;
      path = onlyChild.path;
      current = onlyChild;
    }
  }
  const childDirs = [...current.dirs.values()]
    .map((sub) => finalizeDirNode(sub, compact))
    .sort((a, b) => a.name.localeCompare(b.name));
  const childFiles = [...current.files].sort((a, b) => a.name.localeCompare(b.name));
  let count = childFiles.length;
  let additions = 0;
  let deletions = 0;
  let commentCount = 0;
  for (const file of childFiles) {
    additions += file.additions;
    deletions += file.deletions;
    commentCount += file.commentCount;
  }
  for (const sub of childDirs) {
    count += sub.count;
    additions += sub.additions;
    deletions += sub.deletions;
    commentCount += sub.commentCount;
  }
  return {
    type: 'dir',
    name,
    path,
    count,
    directFileCount: childFiles.length,
    additions,
    deletions,
    commentCount,
    children: [...childDirs, ...childFiles],
  };
}

/**
 * Builds a deterministic directory-first alphabetically sorted tree of changed files with rolled-up
 * counts, `+add / -del` stats, comment counts, and optional single-child directory compaction.
 */
export function buildChangeTree<T extends ChangeTreeItem>(
  items: readonly T[],
  options: BuildChangeTreeOptions = {},
): ChangeTreeNode<T>[] {
  const compact = Boolean(options.compact);
  const root: MutableChangeDir<T> = { name: '', path: '', dirs: new Map(), files: [] };
  for (const item of items) {
    const segments = item.path.split('/').filter(Boolean);
    if (segments.length === 0) continue;
    let cursor = root;
    for (let i = 0; i < segments.length - 1; i++) {
      const segment = segments[i];
      const dirPath = cursor.path ? `${cursor.path}/${segment}` : segment;
      let next = cursor.dirs.get(segment);
      if (!next) {
        next = { name: segment, path: dirPath, dirs: new Map(), files: [] };
        cursor.dirs.set(segment, next);
      }
      cursor = next;
    }
    const hasStats = item.additions !== undefined || item.deletions !== undefined;
    cursor.files.push({
      type: 'file',
      name: segments[segments.length - 1],
      path: item.path,
      count: 1,
      additions: item.additions ?? 0,
      deletions: item.deletions ?? 0,
      commentCount: item.commentCount ?? 0,
      hasStats,
      item,
    });
  }
  const topDirs = [...root.dirs.values()]
    .map((dir) => finalizeDirNode(dir, compact))
    .sort((a, b) => a.name.localeCompare(b.name));
  const topFiles = [...root.files].sort((a, b) => a.name.localeCompare(b.name));
  return [...topDirs, ...topFiles];
}

/** Collects every directory node path in pre-order for Collapse-all / Expand-all controls. */
export function collectTreeDirPaths<T extends ChangeTreeItem>(
  nodes: readonly ChangeTreeNode<T>[],
): string[] {
  const paths: string[] = [];
  const walk = (list: readonly ChangeTreeNode<T>[]) => {
    for (const node of list) {
      if (node.type === 'dir') {
        paths.push(node.path);
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return paths;
}

/** Flattens file items in visible tree pre-order (directories first, then alphabetical files). */
export function flattenTreeFiles<T extends ChangeTreeItem>(
  nodes: readonly ChangeTreeNode<T>[],
): T[] {
  const files: T[] = [];
  const walk = (list: readonly ChangeTreeNode<T>[]) => {
    for (const node of list) {
      if (node.type === 'dir') walk(node.children);
      else files.push(node.item);
    }
  };
  walk(nodes);
  return files;
}
