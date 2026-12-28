import { execFile as execFileCallback } from 'node:child_process';
import { watch } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

import { expandTilde } from './fs-watch.js';
import {
  HEAVY_DIRECTORIES,
  ignoredGitDirectory,
  ignoredWorkspaceDirectory,
  isWatchLimit,
  watchTree,
} from './workspace-tree-watch.js';

/** How often a workspace counts as changed while the system has no watcher to give. */
const POLL_MS = 30_000;
/** One warning per process: the limit is the system's, not one workspace's. */
let warnedOfLimit = false;

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}
function runGit(cwd: string, args: string[], maxBuffer: number): Promise<GitResult> {
  return new Promise((resolve, reject) =>
    execFileCallback(
      'git',
      args,
      {
        cwd,
        timeout: 10_000,
        maxBuffer,
        env: Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
        ),
      },
      (error, stdout, stderr) => {
        // Numeric exit is Git-domain status. Spawn, timeout and signal failures are not plain directories.
        if (error && (typeof error.code !== 'number' || error.killed || error.signal))
          reject(error);
        else resolve({ code: (error?.code as number) ?? 0, stdout, stderr });
      },
    ),
  );
}
const discoverGit = (cwd: string) =>
  runGit(cwd, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], 64 * 1024);

/** Tracked files in directories a watch would leave out, read once per arming. */
async function trackedInHeavyDirectories(cwd: string): Promise<string[]> {
  const { code, stdout } = await runGit(
    cwd,
    ['ls-files', '-z', '--', ...[...HEAVY_DIRECTORIES].map((name) => `:(glob)**/${name}/**`)],
    64 * 1024 * 1024,
  );
  // Outside a repository nothing is tracked; the discovery below reports any other failure.
  return code === 0 ? stdout.split('\0').filter(Boolean) : [];
}

/** Watchers on the workspace and its git metadata. Rejects, with none left, when one fails. */
async function armWatchers(
  actualRoot: string,
  changed: () => void,
  failed: (error: Error) => void,
): Promise<() => void> {
  const closers: Array<() => void> = [];
  let stopped = false;
  let armed = false;
  let failure: Error | undefined;
  const close = () => {
    stopped = true;
    for (const closer of closers) closer();
  };
  const fail = (error: Error) => {
    if (stopped) return;
    close();
    failure = error;
    if (armed) failed(error);
  };
  const ignored = ignoredWorkspaceDirectory(await trackedInHeavyDirectories(actualRoot));
  // Root watch is armed before discovering git metadata so a concurrent checkout is fenced.
  const add = async (target: string) => {
    const initial = await lstat(target);
    closers.push(
      watchTree(target, {
        ignored: target === actualRoot ? ignored : ignoredGitDirectory,
        changed: (filename) => {
          if (stopped) return;
          if (target === actualRoot && filename === '.git')
            fail(new Error('Workspace git binding changed; retry to rearm'));
          else changed();
        },
        failed: fail,
      }),
    );
    // Roots and linked metadata can be atomically removed/replaced. Watching an old inode is insufficient.
    const parent = watch(path.dirname(target), { persistent: false }, async (_, filename) => {
      if (filename != null && filename.toString() !== path.basename(target)) return;
      try {
        const current = await lstat(target);
        if (current.ino !== initial.ino || current.dev !== initial.dev)
          fail(new Error('Workspace source root replaced'));
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    parent.on('error', fail);
    closers.push(() => parent.close());
  };
  try {
    await add(actualRoot);
    const discovery = await discoverGit(actualRoot);
    if (discovery.code === 0) {
      for (const metadata of new Set(discovery.stdout.trim().split('\n'))) {
        const target = await realpath(metadata);
        const relative = path.relative(actualRoot, target);
        if (relative.startsWith('..') || path.isAbsolute(relative)) await add(target);
      }
    } else if (discovery.code !== 128 || !discovery.stderr.includes('not a git repository')) {
      throw new Error(`Git metadata discovery failed (${discovery.code}): ${discovery.stderr}`);
    }
    // Exit 128 with Git's specific diagnostic admits a plain directory, never runner state.
    if (failure) throw failure;
    armed = true;
    return close;
  } catch (error) {
    close();
    throw error;
  }
}

/**
 * Arm workspace files, names, index and refs, without following symlinks or
 * watching heavy directories that hold no tracked file.
 * At the system's watcher or descriptor limit the workspace counts as changed every `pollMs`
 * instead, until a later attempt gets its watchers.
 */
export async function armLocalWorkspace(
  root: string,
  changed: () => void,
  failed: (error: Error) => void,
  { pollMs = POLL_MS }: { pollMs?: number } = {},
): Promise<() => void> {
  const actualRoot = await realpath(expandTilde(root));
  let closeWatchers: (() => void) | undefined;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const stop = () => {
    stopped = true;
    clearTimeout(poll);
    closeWatchers?.();
  };
  const lost = (error: Error) => {
    if (stopped) return;
    if (isWatchLimit(error)) degrade(error);
    else {
      stop();
      failed(error);
    }
  };
  const arm = async () => {
    const close = await armWatchers(actualRoot, changed, lost);
    if (stopped) close();
    else closeWatchers = close;
  };
  const degrade = (error: Error) => {
    closeWatchers = undefined;
    poll = setTimeout(() => {
      // The rearm comes first: what changed before it is covered by the change it reports.
      void arm()
        .catch(lost)
        .then(() => {
          if (!stopped) changed();
        });
    }, pollMs).unref();
    if (warnedOfLimit) return;
    warnedOfLimit = true;
    console.warn(
      '[workspace-watch]',
      JSON.stringify({
        code: 'WORKSPACE_WATCH_LIMIT',
        reason: (error as NodeJS.ErrnoException).code,
        action: `Polling every ${pollMs / 1000}s. On Linux, raise fs.inotify.max_user_watches or max_user_instances; otherwise raise the open file limit.`,
      }),
    );
  };
  try {
    await arm();
  } catch (error) {
    if (!isWatchLimit(error)) throw error;
    degrade(error as Error);
  }
  return stop;
}
