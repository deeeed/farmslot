import { isRunArtifactImagePath } from './runs/artifact-media.js';

export type ArtifactTreeFileType =
  | 'image'
  | 'video'
  | 'markdown'
  | 'json'
  | 'diff'
  | 'log'
  | 'other';

export type ArtifactTreeFileTypeFilter = 'all' | ArtifactTreeFileType;

/** Display order of artifact file type filter chips across Companion and Command Center. */
export const ARTIFACT_TREE_FILE_TYPES: readonly ArtifactTreeFileType[] = [
  'image',
  'video',
  'markdown',
  'json',
  'diff',
  'log',
  'other',
];

export const ARTIFACT_TREE_VIDEO_EXTS = /\.(mp4|mov|webm)$/i;
export const ARTIFACT_TREE_DIFF_EXTS = /(?:^|\/)(?:diff\.txt|.*\.(?:diff|patch))$/i;
export const ARTIFACT_TREE_MARKDOWN_EXTS = /\.(md|markdown)$/i;
export const ARTIFACT_TREE_JSON_EXTS = /\.json$/i;
export const ARTIFACT_TREE_LOG_EXTS = /\.(log|txt)$/i;

/** Minimal artifact metadata required to build an expandable directory tree. */
export interface ArtifactTreeItem {
  path: string;
  purpose?: string;
  label?: string;
  sizeBytes?: number;
  mimeType?: string;
}

export interface ArtifactTreeFileNode<T extends ArtifactTreeItem> {
  kind: 'file';
  artifact: T;
  /** Original index in the caller's artifact array so hosts can open the exact entry. */
  index: number;
  name: string;
  type: ArtifactTreeFileType;
}

/** Repeated runs of one check: same folder, stem, and extension differing only by UUID attempt id. */
export interface ArtifactTreeAttemptsNode<T extends ArtifactTreeItem> {
  kind: 'attempts';
  key: string;
  name: string;
  files: ArtifactTreeFileNode<T>[];
}

export interface ArtifactTreeFolderNode<T extends ArtifactTreeItem> {
  kind: 'folder';
  path: string;
  name: string;
  fileCount: number;
  children: ArtifactTreeNode<T>[];
}

export type ArtifactTreeNode<T extends ArtifactTreeItem> =
  | ArtifactTreeFolderNode<T>
  | ArtifactTreeAttemptsNode<T>
  | ArtifactTreeFileNode<T>;

export interface ArtifactTreeFilter {
  query: string;
  /** Empty means every file type is included. */
  types: ReadonlySet<ArtifactTreeFileType>;
}

export interface ArtifactTreeRow<T extends ArtifactTreeItem> {
  node: ArtifactTreeNode<T>;
  depth: number;
  open: boolean;
}

export type ArtifactTreeKeyFileKind = 'report' | 'review' | 'learnings' | 'diff';

export interface ArtifactTreeKeyFile {
  kind: ArtifactTreeKeyFileKind;
  label: string;
  index: number;
}

export type ArtifactTreeKeyAction =
  | { kind: 'focus'; row: number }
  | { kind: 'toggle'; row: number }
  | { kind: 'open'; row: number };

export interface ArtifactMatchSegment {
  text: string;
  match: boolean;
}

const ATTEMPT_NAME = /^(.+)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(\.[^/]+)$/i;

export function normalizeArtifactTreePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

export function artifactTreeBasename(path: string, fallback = path): string {
  const normalized = normalizeArtifactTreePath(path);
  return normalized.split('/').pop() || fallback;
}

export function isArtifactTreeDiffFile(
  artifact: Pick<ArtifactTreeItem, 'path' | 'purpose'>,
): boolean {
  const purpose = (artifact.purpose ?? '').toLowerCase();
  return ARTIFACT_TREE_DIFF_EXTS.test(artifact.path) || purpose.includes('diff');
}

export function classifyArtifactTreeFileType(
  artifact: Pick<ArtifactTreeItem, 'path' | 'purpose' | 'mimeType'>,
): ArtifactTreeFileType {
  const mime = (artifact.mimeType ?? '').toLowerCase();
  if (isRunArtifactImagePath(artifact.path) || mime.startsWith('image/')) return 'image';
  if (ARTIFACT_TREE_VIDEO_EXTS.test(artifact.path) || mime.startsWith('video/')) return 'video';
  if (ARTIFACT_TREE_MARKDOWN_EXTS.test(artifact.path) || mime === 'text/markdown')
    return 'markdown';
  if (ARTIFACT_TREE_JSON_EXTS.test(artifact.path) || mime === 'application/json') return 'json';
  if (isArtifactTreeDiffFile(artifact)) return 'diff';
  if (ARTIFACT_TREE_LOG_EXTS.test(artifact.path)) return 'log';
  return 'other';
}

export function countArtifactTreeFileTypes(
  artifacts: readonly Pick<ArtifactTreeItem, 'path' | 'purpose' | 'mimeType'>[],
): Record<ArtifactTreeFileTypeFilter, number> {
  const counts: Record<ArtifactTreeFileTypeFilter, number> = {
    all: artifacts.length,
    image: 0,
    video: 0,
    markdown: 0,
    json: 0,
    diff: 0,
    log: 0,
    other: 0,
  };
  for (const artifact of artifacts) counts[classifyArtifactTreeFileType(artifact)] += 1;
  return counts;
}

export function artifactTreeFileTypeLabel(type: ArtifactTreeFileTypeFilter): string {
  switch (type) {
    case 'all':
      return 'All types';
    case 'image':
      return 'Images';
    case 'video':
      return 'Videos';
    case 'markdown':
      return 'Markdown';
    case 'json':
      return 'JSON';
    case 'diff':
      return 'Diffs';
    case 'log':
      return 'Logs';
    case 'other':
      return 'Other files';
  }
}

export function artifactTreeFileTypeBadge(type: ArtifactTreeFileTypeFilter): string {
  switch (type) {
    case 'image':
      return 'IMAGE';
    case 'video':
      return 'VIDEO';
    case 'markdown':
      return 'MD';
    case 'json':
      return 'JSON';
    case 'diff':
      return 'DIFF';
    case 'log':
      return 'LOG';
    case 'other':
      return 'FILE';
    case 'all':
      return 'ALL';
  }
}

export function artifactTreeQueryTerms(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

export function matchesArtifactTreeFilter(
  artifact: ArtifactTreeItem,
  filter: ArtifactTreeFilter,
): boolean {
  if (filter.types.size && !filter.types.has(classifyArtifactTreeFileType(artifact))) return false;
  const terms = artifactTreeQueryTerms(filter.query);
  if (!terms.length) return true;
  const haystack =
    `${artifact.path} ${artifact.label ?? ''} ${artifact.purpose ?? ''}`.toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export function artifactTreeNodeKey(node: ArtifactTreeNode<ArtifactTreeItem>): string {
  if (node.kind === 'folder') return `dir:${node.path}`;
  if (node.kind === 'attempts') return `attempts:${node.key}`;
  return `file:${node.artifact.path}`;
}

/**
 * Builds a hierarchical folder/file tree from flat artifact paths:
 * - Filters by search query terms and selected file types
 * - Separates folders first (sorted alphabetically), then attempt groups & files (sorted alphabetically)
 * - Merges single-child folder chains (e.g. `checks/CHECKLIST.md/`)
 * - Groups UUID-suffixed repeated attempts under an expandable attempt node
 */
export function buildArtifactTree<T extends ArtifactTreeItem>(
  artifacts: readonly T[],
  filter: ArtifactTreeFilter,
): ArtifactTreeFolderNode<T> {
  const root: ArtifactTreeFolderNode<T> = {
    kind: 'folder',
    path: '',
    name: '',
    fileCount: 0,
    children: [],
  };

  artifacts.forEach((artifact, index) => {
    if (!matchesArtifactTreeFilter(artifact, filter)) return;
    const normalizedPath = normalizeArtifactTreePath(artifact.path);
    const segments = normalizedPath.split('/').filter(Boolean);
    let folder = root;
    for (const segment of segments.slice(0, -1)) {
      const path = folder.path ? `${folder.path}/${segment}` : segment;
      let next = folder.children.find(
        (child): child is ArtifactTreeFolderNode<T> =>
          child.kind === 'folder' && child.path === path,
      );
      if (!next) {
        next = { kind: 'folder', path, name: segment, fileCount: 0, children: [] };
        folder.children.push(next);
      }
      folder = next;
    }
    folder.children.push({
      kind: 'file',
      artifact,
      index,
      name: artifactTreeBasename(artifact.path),
      type: classifyArtifactTreeFileType(artifact),
    });
  });

  return finishFolder(root);
}

function finishFolder<T extends ArtifactTreeItem>(
  folder: ArtifactTreeFolderNode<T>,
): ArtifactTreeFolderNode<T> {
  const folders = folder.children
    .filter((child): child is ArtifactTreeFolderNode<T> => child.kind === 'folder')
    .map((child) => mergeSingleFolderChain(finishFolder(child)));
  const files = folder.children.filter(
    (child): child is ArtifactTreeFileNode<T> => child.kind === 'file',
  );
  folder.children = [
    ...folders.sort((a, b) => a.name.localeCompare(b.name)),
    ...groupAttempts(folder.path, files).sort((a, b) => a.name.localeCompare(b.name)),
  ];
  folder.fileCount = files.length + folders.reduce((total, child) => total + child.fileCount, 0);
  return folder;
}

function mergeSingleFolderChain<T extends ArtifactTreeItem>(
  folder: ArtifactTreeFolderNode<T>,
): ArtifactTreeFolderNode<T> {
  const [only] = folder.children;
  if (folder.children.length !== 1 || only?.kind !== 'folder') return folder;
  return { ...only, name: `${folder.name}/${only.name}` };
}

function groupAttempts<T extends ArtifactTreeItem>(
  folderPath: string,
  files: ArtifactTreeFileNode<T>[],
): Array<ArtifactTreeFileNode<T> | ArtifactTreeAttemptsNode<T>> {
  const groups = new Map<string, ArtifactTreeFileNode<T>[]>();
  for (const file of files) {
    const match = ATTEMPT_NAME.exec(file.name);
    if (!match) continue;
    const name = `${match[1]}-*${match[2]}`;
    groups.set(name, [...(groups.get(name) ?? []), file]);
  }
  const grouped = new Set<ArtifactTreeFileNode<T>>();
  const nodes: Array<ArtifactTreeFileNode<T> | ArtifactTreeAttemptsNode<T>> = [];
  for (const [name, members] of groups) {
    if (members.length < 2) continue;
    members.forEach((member) => grouped.add(member));
    nodes.push({ kind: 'attempts', key: `${folderPath}/${name}`, name, files: members });
  }
  return [...nodes, ...files.filter((file) => !grouped.has(file))];
}

/** Flattens visible rows in display order; open folders and attempt groups emit their children. */
export function flattenArtifactTreeRows<T extends ArtifactTreeItem>(
  root: ArtifactTreeFolderNode<T>,
  isOpen: (key: string, soleChild: boolean) => boolean,
): ArtifactTreeRow<T>[] {
  const rows: ArtifactTreeRow<T>[] = [];
  const visit = (nodes: readonly ArtifactTreeNode<T>[], depth: number) => {
    for (const node of nodes) {
      if (node.kind === 'file') {
        rows.push({ node, depth, open: false });
        continue;
      }
      const open = isOpen(artifactTreeNodeKey(node), nodes.length === 1);
      rows.push({ node, depth, open });
      if (open) visit(node.kind === 'folder' ? node.children : node.files, depth + 1);
    }
  };
  visit(root.children, 0);
  return rows;
}

/** Collects every expandable node key (folders and attempt groups) for Expand All / Collapse All. */
export function collectExpandableArtifactTreeKeys<T extends ArtifactTreeItem>(
  root: ArtifactTreeFolderNode<T>,
): string[] {
  const keys: string[] = [];
  const visit = (nodes: readonly ArtifactTreeNode<T>[]) => {
    for (const node of nodes) {
      if (node.kind === 'file') continue;
      keys.push(artifactTreeNodeKey(node));
      if (node.kind === 'folder') visit(node.children);
    }
  };
  visit(root.children);
  return keys;
}

/** Counts folder nodes in the tree (excluding root and attempt groups). */
export function countArtifactTreeFolders<T extends ArtifactTreeItem>(
  root: ArtifactTreeFolderNode<T>,
): number {
  let count = 0;
  const visit = (nodes: readonly ArtifactTreeNode<T>[]) => {
    for (const node of nodes) {
      if (node.kind !== 'folder') continue;
      count += 1;
      visit(node.children);
    }
  };
  visit(root.children);
  return count;
}

/**
 * Returns the expandable ancestor node keys needed to reveal `targetPath` in `root`
 * (works even when single-child folder chains have been merged).
 */
export function ancestorArtifactTreeKeysForPath<T extends ArtifactTreeItem>(
  root: ArtifactTreeFolderNode<T>,
  targetPath: string,
): string[] {
  const normalizedTarget = normalizeArtifactTreePath(targetPath);
  if (!normalizedTarget) return [];
  const found: string[] = [];
  const search = (nodes: readonly ArtifactTreeNode<T>[], ancestors: string[]): boolean => {
    for (const node of nodes) {
      if (node.kind === 'file') {
        if (normalizeArtifactTreePath(node.artifact.path) === normalizedTarget) {
          found.push(...ancestors);
          return true;
        }
        continue;
      }
      const key = artifactTreeNodeKey(node);
      const nextAncestors = [...ancestors, key];
      if (node.kind === 'attempts') {
        if (
          node.files.some(
            (file) => normalizeArtifactTreePath(file.artifact.path) === normalizedTarget,
          )
        ) {
          found.push(...nextAncestors);
          return true;
        }
        continue;
      }
      if (search(node.children, nextAncestors)) return true;
    }
    return false;
  };
  search(root.children, []);
  return found;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Splits `text` into highlighted and plain segments for the first matching query term. */
export function highlightArtifactMatchSegments(
  text: string,
  query: string,
): ArtifactMatchSegment[] {
  const terms = artifactTreeQueryTerms(query);
  if (!terms.length || !text) return [{ text, match: false }];
  for (const term of terms) {
    const match = new RegExp(escapeRegExp(term), 'i').exec(text);
    if (!match || match.index === undefined) continue;
    const start = match.index;
    const end = start + match[0].length;
    const segments: ArtifactMatchSegment[] = [];
    if (start > 0) segments.push({ text: text.slice(0, start), match: false });
    segments.push({ text: text.slice(start, end), match: true });
    if (end < text.length) segments.push({ text: text.slice(end), match: false });
    return segments;
  }
  return [{ text, match: false }];
}

const KEY_FILES: ReadonlyArray<{
  kind: ArtifactTreeKeyFileKind;
  label: string;
  matches: (artifact: ArtifactTreeItem, name: string) => boolean;
  prefer: 'shallowest' | 'latest';
}> = [
  {
    kind: 'report',
    label: 'Report',
    matches: (artifact, name) => name === 'report.md' || artifact.purpose === 'report',
    prefer: 'shallowest',
  },
  {
    kind: 'review',
    label: 'Review',
    matches: (artifact, name) => name === 'review.md' || artifact.purpose === 'review',
    prefer: 'latest',
  },
  {
    kind: 'learnings',
    label: 'Learnings',
    matches: (artifact, name) => name === 'learnings.md' || artifact.purpose === 'learnings',
    prefer: 'shallowest',
  },
  {
    kind: 'diff',
    label: 'Diff',
    matches: (artifact) => classifyArtifactTreeFileType(artifact) === 'diff',
    prefer: 'shallowest',
  },
];

/** Picks the primary entry-point files (Report, Review, Learnings, Diff) in reading order. */
export function selectArtifactTreeKeyFiles(
  artifacts: readonly ArtifactTreeItem[],
): ArtifactTreeKeyFile[] {
  return KEY_FILES.flatMap(({ kind, label, matches, prefer }) => {
    const candidates = artifacts
      .map((artifact, index) => ({ artifact, index }))
      .filter(({ artifact }) =>
        matches(artifact, artifactTreeBasename(artifact.path).toLowerCase()),
      );
    if (!candidates.length) return [];
    const depth = (path: string) => normalizeArtifactTreePath(path).split('/').length;
    const [best] = candidates.sort((a, b) =>
      prefer === 'shallowest'
        ? depth(a.artifact.path) - depth(b.artifact.path) ||
          a.artifact.path.localeCompare(b.artifact.path)
        : b.artifact.path.localeCompare(a.artifact.path, undefined, { numeric: true }),
    );
    return best ? [{ kind, label, index: best.index }] : [];
  });
}

/** Keyboard explorer navigation over visible rows. */
export function artifactTreeKeyAction(
  rows: readonly ArtifactTreeRow<ArtifactTreeItem>[],
  focused: number,
  key: string,
): ArtifactTreeKeyAction | null {
  const row = rows[focused];
  if (!row) return null;
  const focus = (target: number) =>
    target >= 0 && target < rows.length && target !== focused
      ? ({ kind: 'focus', row: target } as const)
      : null;
  const fileAfter = (step: 1 | -1) => {
    for (let index = focused + step; index >= 0 && index < rows.length; index += step)
      if (rows[index]?.node.kind === 'file') return focus(index);
    return null;
  };
  switch (key) {
    case 'ArrowDown':
      return focus(focused + 1);
    case 'ArrowUp':
      return focus(focused - 1);
    case 'Home':
      return focus(0);
    case 'End':
      return focus(rows.length - 1);
    case ']':
      return fileAfter(1);
    case '[':
      return fileAfter(-1);
    case 'ArrowRight':
      if (row.node.kind === 'file') return null;
      return row.open ? focus(focused + 1) : { kind: 'toggle', row: focused };
    case 'ArrowLeft': {
      if (row.node.kind !== 'file' && row.open) return { kind: 'toggle', row: focused };
      for (let index = focused - 1; index >= 0; index--)
        if ((rows[index]?.depth ?? 0) < row.depth) return focus(index);
      return null;
    }
    case 'Enter':
    case ' ':
      return row.node.kind === 'file'
        ? { kind: 'open', row: focused }
        : { kind: 'toggle', row: focused };
    default:
      return null;
  }
}
