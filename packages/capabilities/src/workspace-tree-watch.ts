import { type FSWatcher, lstatSync, readdirSync, watch } from 'node:fs';
import path from 'node:path';

/** Dependencies, build output and caches, at any depth: large, busy, and not what a panel shows. */
export const HEAVY_DIRECTORIES: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '.yarn',
  'dist',
  'build',
  '.next',
  '.expo',
  '.gradle',
  'Pods',
  'DerivedData',
  'target',
  '.turbo',
  '.cache',
  'temp',
]);
/** Content-addressed stores. HEAD, the index and refs say when what they hold comes into use. */
const GIT_STORES: ReadonlySet<string> = new Set(['objects', 'lfs']);

/** Whether a directory, given as its path below the watched one, is left out. */
type IgnoreDirectory = (segments: readonly string[]) => boolean;

export const ignoredGitDirectory: IgnoreDirectory = (segments) =>
  segments.length > 0 && GIT_STORES.has(segments[0]);

/**
 * What a workspace watch leaves out. The checkout's own `.git` stays watched for its index, HEAD
 * and refs, and so does a heavy directory that holds one of the `tracked` files: it is source.
 */
export function ignoredWorkspaceDirectory(tracked: readonly string[] = []): IgnoreDirectory {
  const source = new Set<string>();
  for (const file of tracked) {
    const segments = file.split('/');
    for (let depth = 1; depth < segments.length; depth++)
      if (HEAVY_DIRECTORIES.has(segments[depth - 1]))
        source.add(segments.slice(0, depth).join('/'));
  }
  return (segments) =>
    segments[0] === '.git'
      ? ignoredGitDirectory(segments.slice(1))
      : segments.some(
          (segment, index) =>
            HEAVY_DIRECTORIES.has(segment) && !source.has(segments.slice(0, index + 1).join('/')),
        );
}

/** The system's watcher or descriptor limit, as opposed to a problem with the directory. */
export function isWatchLimit(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOSPC' || code === 'EMFILE' || code === 'ENFILE';
}

function isGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export interface TreeWatchOptions {
  ignored: IgnoreDirectory;
  /** A path below the root, or null when the system names none. */
  changed: (relative: string | null) => void;
  failed: (error: Error) => void;
  /** Whether the system watches a whole tree with one watcher. Linux does not. */
  recursive?: boolean;
}

/** Watches a tree without its ignored directories. Throws when it cannot be armed. */
export function watchTree(root: string, options: TreeWatchOptions): () => void {
  const { ignored, changed, failed, recursive = process.platform !== 'linux' } = options;
  if (!recursive) return watchDirectories(root, options);
  const watcher = watch(root, { recursive: true, persistent: false }, (_, filename) => {
    const relative = filename?.toString() ?? null;
    if (!relative || !ignored(relative.split(path.sep).slice(0, -1))) changed(relative);
  });
  watcher.on('error', failed);
  return () => watcher.close();
}

/**
 * One watcher per directory. Node's own recursive watch does the same on Linux, but it cannot
 * leave a directory out before Node 24, and node_modules alone can use up the system's watchers.
 */
function watchDirectories(root: string, { ignored, changed, failed }: TreeWatchOptions) {
  const watchers = new Map<string, FSWatcher>();
  let closed = false;
  const close = () => {
    closed = true;
    for (const watcher of watchers.values()) watcher.close();
    watchers.clear();
  };
  const forget = (relative: string) => {
    if (!watchers.has(relative)) return;
    for (const [directory, watcher] of watchers)
      if (directory === relative || directory.startsWith(relative + path.sep)) {
        watcher.close();
        watchers.delete(directory);
      }
  };
  const arm = (start: string) => {
    const pending = [start];
    for (let relative = pending.pop(); relative !== undefined; relative = pending.pop()) {
      const parent = relative;
      try {
        const watcher = watch(path.join(root, parent), { persistent: false }, (event, name) =>
          observe(parent, event, name?.toString()),
        );
        watcher.on('error', failed);
        watchers.set(parent, watcher);
        // Listed after its watcher is armed, so a directory made in between is seen either way.
        for (const entry of readdirSync(path.join(root, parent), { withFileTypes: true })) {
          const child = path.join(parent, entry.name);
          if (entry.isDirectory() && !watchers.has(child) && !ignored(child.split(path.sep)))
            pending.push(child);
        }
      } catch (error) {
        // Removed while the tree was read; its parent's watcher reports that.
        if (parent === '' || !isGone(error)) throw error;
        forget(parent);
      }
    }
  };
  const isDirectory = (relative: string) =>
    lstatSync(path.join(root, relative), { throwIfNoEntry: false })?.isDirectory() === true;
  const observe = (parent: string, event: string, name: string | undefined) => {
    if (closed) return;
    const child = name === undefined ? null : path.join(parent, name);
    changed(child);
    if (child === null || event !== 'rename' || ignored(child.split(path.sep))) return;
    try {
      forget(child);
      if (closed || !isDirectory(child)) return;
      arm(child);
    } catch (error) {
      if (!isGone(error)) failed(error as Error);
      return;
    }
    // Files that landed before the new directory was watched.
    changed(child);
  };
  try {
    arm('');
  } catch (error) {
    close();
    throw error;
  }
  return close;
}
