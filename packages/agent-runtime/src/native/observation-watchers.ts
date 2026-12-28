import { type FSWatcher, watch } from 'node:fs';
import { basename } from 'node:path';

/** Directories that change without changing what a scan reads. */
const IGNORED_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  '.yarn',
  'dist',
  'app',
  'runs',
  'task-pins',
  'blobs',
]);

/** How often changes are looked for while the system has no watcher to give. */
const POLL_MS = 5_000;

/** The system's watcher or descriptor limit, as opposed to a problem with the directory. */
function isWatchLimit(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOSPC' || code === 'EMFILE' || code === 'ENFILE';
}

/** Whether a watch event can concern a scanned file. A missing name can. */
export function relevantChange(filename: string | null | undefined): boolean {
  if (!filename) return true;
  // Streaming hosts commit a small metadata receipt on semantic transitions.
  // Text appends are delivered by the existing host socket, never journal rescans.
  if (filename.endsWith('.journal') || filename.endsWith('.tmp')) return false;
  return !IGNORED_DIRECTORIES.has(filename.split(/[\\/]/, 1)[0]);
}

/**
 * Non-recursive watchers on a set of directories. At the system's watcher limit it polls instead,
 * says so once, and takes watchers again when a later poll can get them.
 */
export class DirectoryWatchers {
  private watchers: FSWatcher[] = [];
  private identity = '';
  /** A watched directory itself changed, so its watcher may follow a deleted one. */
  private stale = false;
  private poll?: ReturnType<typeof setInterval>;
  private warned = false;

  constructor(
    private readonly onChange: () => void,
    private readonly onError: () => void,
  ) {}

  /** True while changes are polled for because the system refused a watcher. */
  get polling(): boolean {
    return this.poll !== undefined;
  }

  /**
   * `identity` names the directories' current inodes: the same one keeps the watchers, unless a
   * directory reported its own change. Linux can give a replacement its predecessor's inode.
   */
  arm(paths: readonly string[], identity: string, force: boolean): void {
    const kept = this.watchers.length > 0 && !this.stale && identity === this.identity;
    if (!force && !this.polling && kept) return;
    this.closeWatchers();
    this.identity = identity;
    this.stale = false;
    try {
      for (const path of paths) this.watch(path);
    } catch (error) {
      if (!isWatchLimit(error)) throw error;
      this.degrade(error);
      return;
    }
    clearInterval(this.poll);
    this.poll = undefined;
  }

  close(): void {
    this.closeWatchers();
    clearInterval(this.poll);
    this.poll = undefined;
  }

  private watch(path: string): void {
    const watcher = watch(path, { recursive: false }, (_event, filename) => {
      const name = filename?.toString();
      // inotify reports the watched directory's own deletion under that directory's name.
      if (process.platform === 'linux' && name === basename(path)) this.stale = true;
      if (relevantChange(name)) this.onChange();
    });
    watcher.on('error', (error) => {
      if (!this.watchers.includes(watcher)) return; // Closed since; its successor reports.
      if (isWatchLimit(error)) this.degrade(error);
      else this.onError();
    });
    this.watchers.push(watcher);
  }

  private closeWatchers(): void {
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
  }

  /** Every read still scans for itself, so polling costs only the delay of an unasked update. */
  private degrade(error: unknown): void {
    this.closeWatchers();
    this.poll ??= setInterval(this.onChange, POLL_MS).unref();
    if (this.warned) return;
    this.warned = true;
    console.warn(
      '[native-observation]',
      JSON.stringify({
        code: 'NATIVE_WATCH_LIMIT',
        reason: (error as NodeJS.ErrnoException).code,
        action: `Polling every ${POLL_MS / 1000}s. On Linux, raise fs.inotify.max_user_watches or max_user_instances.`,
      }),
    );
  }
}
