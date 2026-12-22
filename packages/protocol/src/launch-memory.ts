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

/** `memory` after a launch in `path` on `nodeId`. A value it cannot keep leaves that part as it was. */
export function recordLaunch(memory: LaunchMemory, nodeId: string, path: string): LaunchMemory {
  if (!isLaunchNodeId(nodeId)) return memory;
  const folder = { nodeId, path: normalizeLaunchFolder(path) };
  if (!isLaunchFolder(folder.path)) return { ...memory, lastNodeId: nodeId };
  const others = memory.recentFolders.filter((entry) => folderKey(entry) !== folderKey(folder));
  return {
    lastNodeId: nodeId,
    recentFolders: [folder, ...others].slice(0, MAX_RECENT_LAUNCH_FOLDERS),
  };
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
