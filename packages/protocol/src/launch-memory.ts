import { tmuxSessionCwdError } from './rpc/tmux.js';

/** A folder someone started a terminal or chat in, on the machine it belongs to. */
export interface RecentLaunchFolder {
  nodeId: string;
  /** Absolute, or `~` and `~/…` in that machine's home folder. */
  path: string;
}

/** Where one identity last launched. CLI Terminal and New Chat both read and update it. */
export interface LaunchMemory {
  /** Empty until the first launch. The machine may since have gone, so match it before use. */
  lastNodeId: string;
  /** Most recent first, each folder once per machine. */
  recentFolders: readonly RecentLaunchFolder[];
}

export const EMPTY_LAUNCH_MEMORY: LaunchMemory = { lastNodeId: '', recentFolders: [] };

export const MAX_RECENT_LAUNCH_FOLDERS = 10;
const MAX_LAUNCH_NODE_ID = 128;
/** Longer folders still launch; they are only not remembered. */
const MAX_LAUNCH_FOLDER = 1024;

/** The one spelling a folder is kept under: no surrounding spaces, no trailing slash. */
export function normalizeLaunchFolder(path: string): string {
  const trimmed = path.trim();
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') || '/' : trimmed;
}

function isLaunchNodeId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_LAUNCH_NODE_ID &&
    /^[A-Za-z0-9][\w.:-]*$/.test(value)
  );
}

function isLaunchFolder(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_LAUNCH_FOLDER &&
    value === normalizeLaunchFolder(value) &&
    tmuxSessionCwdError(value) === undefined
  );
}

function hasExactly(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

const folderKey = ({ nodeId, path }: RecentLaunchFolder) => `${nodeId}\0${path}`;

function isRecentLaunchFolder(value: unknown): value is RecentLaunchFolder {
  return (
    hasExactly(value, ['nodeId', 'path']) &&
    isLaunchNodeId(value.nodeId) &&
    isLaunchFolder(value.path)
  );
}

/** Strict: nothing but machine ids and folders, within the bound and without repeats. */
export function isLaunchMemory(value: unknown): value is LaunchMemory {
  if (!hasExactly(value, ['lastNodeId', 'recentFolders'])) return false;
  const { lastNodeId, recentFolders } = value;
  return (
    (lastNodeId === '' || isLaunchNodeId(lastNodeId)) &&
    Array.isArray(recentFolders) &&
    recentFolders.length <= MAX_RECENT_LAUNCH_FOLDERS &&
    recentFolders.every(isRecentLaunchFolder) &&
    new Set(recentFolders.map(folderKey)).size === recentFolders.length
  );
}

/** One launch, to add to the saved memory. A folder that cannot be kept leaves only the machine. */
export function launchRecord(nodeId: string, path: string): LaunchMemory | undefined {
  if (!isLaunchNodeId(nodeId)) return undefined;
  const folder = { nodeId, path: normalizeLaunchFolder(path) };
  return { lastNodeId: nodeId, recentFolders: isLaunchFolder(folder.path) ? [folder] : [] };
}

/** `saved` with the launches in `added` in front, or `saved` itself when they change nothing. */
export function mergeLaunchMemory(saved: LaunchMemory, added: LaunchMemory): LaunchMemory {
  const keys = new Set(added.recentFolders.map(folderKey));
  const rest = saved.recentFolders.filter((entry) => !keys.has(folderKey(entry)));
  const merged = {
    lastNodeId: added.lastNodeId || saved.lastNodeId,
    recentFolders: [...added.recentFolders, ...rest].slice(0, MAX_RECENT_LAUNCH_FOLDERS),
  };
  const unchanged =
    merged.lastNodeId === saved.lastNodeId &&
    merged.recentFolders.length === saved.recentFolders.length &&
    merged.recentFolders.every(
      (entry, index) => folderKey(entry) === folderKey(saved.recentFolders[index]!),
    );
  return unchanged ? saved : merged;
}

/** `memory` with launches kept under `from` moved to `to`, each folder still once per machine. */
export function renameLaunchNode(memory: LaunchMemory, from: string, to: string): LaunchMemory {
  const rename = (nodeId: string) => (nodeId === from ? to : nodeId);
  const folders = new Map<string, RecentLaunchFolder>();
  for (const { nodeId, path } of memory.recentFolders) {
    const folder = { nodeId: rename(nodeId), path };
    // Setting a key again keeps its first, most recent place.
    folders.set(folderKey(folder), folder);
  }
  return { lastNodeId: rename(memory.lastNodeId), recentFolders: [...folders.values()] };
}

/** Folders to offer on `nodeId`: its own first, then those of other machines, each path once. */
export function launchFoldersFor(memory: LaunchMemory, nodeId: string): RecentLaunchFolder[] {
  const own = memory.recentFolders.filter((entry) => entry.nodeId === nodeId);
  const paths = new Set(own.map((entry) => entry.path));
  const others = memory.recentFolders.filter((entry) => {
    if (paths.has(entry.path)) return false;
    paths.add(entry.path);
    return true;
  });
  return [...own, ...others];
}
