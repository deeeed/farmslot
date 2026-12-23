// Lists every file of a workspace, for the machine that holds it: the node, and the gateway for
// its own machine. Callers decide when a held list is out of date; nothing here watches.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { type Dirent } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import {
  type NodeFsIndexParams,
  WORKSPACE_INDEX_PATH_LIMIT,
  type WorkspaceIndexDelta,
  type WorkspaceIndexResult,
  type WorkspaceIndexSource,
} from '@farmslot/protocol/rpc';
import { diffSortedPaths } from '@farmslot/protocol/workspace-files';

import { expandTilde } from './fs-watch.js';

/** Revisions a reader may hold and still be sent a delta, the current one included. */
const HELD_REVISIONS = 4;
const HELD_WORKSPACES = 16;
/** Without a watcher, a new untracked file shows only in a new list. */
const UNWATCHED_MAX_AGE_MS = 30_000;
/** Far past the path limit; a runaway directory must not fill memory. */
const MAX_LIST_BYTES = 128 * 1024 * 1024;
const LIST_TIMEOUT_MS = 60_000;
const WALK_IGNORED: ReadonlySet<string> = new Set([
  '.git',
  '.cache',
  '.gradle',
  '.next',
  '.turbo',
  '.venv',
  '__pycache__',
  'DerivedData',
  'Pods',
  'build',
  'coverage',
  'dist',
  'node_modules',
  'target',
]);
const GIT_LIST = ['--no-optional-locks', 'ls-files', '-z'];

interface Listing {
  paths: string[];
  source: WorkspaceIndexSource;
  truncated: boolean;
}
interface HeldIndex extends Omit<WorkspaceIndexResult, 'full' | 'delta'> {
  paths: string[];
  /** Oldest first; the last one leads to `revision`. */
  steps: WorkspaceIndexDelta[];
  listedAt: number;
  /** Read before listing, when nothing watches the workspace. */
  gitState?: string;
}
interface CommandList {
  code: number;
  entries: string[];
  overflow: boolean;
  stderr: string;
}

function childEnv(): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    LC_ALL: 'C',
  };
}

/** Runs a command that prints NUL-separated paths. Rejects when it cannot start or is killed. */
function runList(command: string, args: readonly string[], cwd: string): Promise<CommandList> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Not `spawn`'s own timeout: its timer outlives a command that could not start.
    const timer = setTimeout(() => child.kill(), LIST_TIMEOUT_MS);
    const chunks: Buffer[] = [];
    let bytes = 0;
    let overflow = false;
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      if (overflow) return;
      chunks.push(chunk);
      bytes += chunk.length;
      if (bytes > MAX_LIST_BYTES) {
        overflow = true;
        child.kill();
      }
    });
    child.stderr.setEncoding('utf8').on('data', (text: string) => {
      if (stderr.length < 4096) stderr += text;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (signal && !overflow) {
        reject(new Error(`${command} stopped by ${signal} while listing the workspace`));
        return;
      }
      const entries = Buffer.concat(chunks).toString('utf8').split('\0');
      // The text after the last NUL is empty, or a path cut by the byte limit.
      entries.pop();
      resolve({ code: code ?? 0, entries, overflow, stderr });
    });
  });
}

/** Undefined when `root` is not in a Git work tree. */
async function listGit(root: string): Promise<Listing | undefined> {
  const [present, deleted] = await Promise.all([
    runList('git', [...GIT_LIST, '--cached', '--others', '--exclude-standard'], root),
    runList('git', [...GIT_LIST, '--deleted'], root),
  ]).catch((error: NodeJS.ErrnoException) => {
    // A machine without Git is listed like a directory outside Git. A missing root is an error.
    if (error.code === 'ENOENT') return stat(root).then(() => [undefined, undefined]);
    throw error;
  });
  if (!present || !deleted) return undefined;
  const failed = [present, deleted].find((list) => list.code !== 0 && !list.overflow);
  if (failed) {
    if (/not a git repository|must be run in a work tree/.test(failed.stderr)) return undefined;
    throw new Error(failed.stderr.trim() || `git ls-files exited with code ${failed.code}`);
  }
  const gone = new Set(deleted.entries);
  return {
    source: 'git',
    // A nested repository is listed as `dir/`.
    paths: present.entries.filter((entry) => !gone.has(entry) && !entry.endsWith('/')),
    truncated: present.overflow,
  };
}

/** Undefined when this machine has no ripgrep. */
async function listRipgrep(root: string): Promise<Listing | undefined> {
  const args = ['--no-config', '--files', '--hidden', '--null', '--no-require-git', '-g', '!.git'];
  const listed = await runList('rg', args, root).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  // 1 is an empty directory; 2 with paths is a subdirectory it may not read.
  if (!listed || (listed.code > 1 && !listed.entries.length)) return undefined;
  return { source: 'rg', paths: listed.entries, truncated: listed.overflow };
}

async function readDirectory(directory: string): Promise<Dirent[]> {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    // Removed meanwhile, or closed to this user: the rest of the workspace still lists.
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as { code: string }).code))
      return [];
    throw error;
  }
}

/** Files under `start`, breadth first in name order, so a cut list is the same one every time. */
async function walk(
  root: string,
  start: string,
  limit: number,
  ignored: ReadonlySet<string>,
): Promise<{ paths: string[]; truncated: boolean }> {
  const paths: string[] = [];
  const directories = [start];
  for (let at = 0; at < directories.length; at++) {
    const directory = directories[at];
    const entries = await readDirectory(path.join(root, directory));
    entries.sort((left, right) => (left.name < right.name ? -1 : 1));
    for (const entry of entries) {
      const relative = directory ? `${directory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!ignored.has(entry.name)) directories.push(relative);
      } else if (entry.isFile()) {
        if (paths.length >= limit) return { paths, truncated: true };
        paths.push(relative);
      }
    }
  }
  return { paths, truncated: false };
}

async function listWalk(root: string): Promise<Listing> {
  await stat(root);
  return { source: 'walk', ...(await walk(root, '', WORKSPACE_INDEX_PATH_LIMIT, WALK_IGNORED)) };
}

/** The run's task directory relative to the workspace; undefined when it is outside. */
function taskDirectoryWithin(root: string, taskDir: string | undefined): string | undefined {
  if (!taskDir) return undefined;
  const relative = path.relative(root, path.resolve(root, expandTilde(taskDir)));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
  return relative.split(path.sep).join('/');
}

async function listWorkspace(root: string, taskDir: string | undefined): Promise<Listing> {
  const task = taskDirectoryWithin(root, taskDir);
  const [listed, taskFiles] = await Promise.all([
    listGit(root).then(async (git) => git ?? (await listRipgrep(root)) ?? (await listWalk(root))),
    task ? walk(root, task, WORKSPACE_INDEX_PATH_LIMIT, new Set(['.git'])) : undefined,
  ]);
  const paths = [...new Set([...listed.paths, ...(taskFiles?.paths ?? [])])].sort();
  const truncated =
    listed.truncated || Boolean(taskFiles?.truncated) || paths.length > WORKSPACE_INDEX_PATH_LIMIT;
  if (paths.length <= WORKSPACE_INDEX_PATH_LIMIT) return { ...listed, paths, truncated };
  const kept = new Set(taskFiles?.paths);
  let room = WORKSPACE_INDEX_PATH_LIMIT - kept.size;
  return {
    ...listed,
    paths: paths.filter((entry) => kept.has(entry) || room-- > 0),
    truncated,
  };
}

/** The Git directory of the work tree holding `root`, found as Git finds it; no process. */
async function gitDirectory(root: string): Promise<string | undefined> {
  for (let at = root; ; at = path.dirname(at)) {
    const binding = path.join(at, '.git');
    const info = await stat(binding).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
      throw error;
    });
    if (info?.isDirectory()) return binding;
    // A linked worktree's `.git` is a file that names its directory.
    if (info) {
      const named = /^gitdir: (.+)$/m.exec(await readFile(binding, 'utf8'))?.[1];
      return named && path.resolve(at, named.trim());
    }
    if (path.dirname(at) === at) return undefined;
  }
}

function whenPresent<T>(read: Promise<T>): Promise<T | undefined> {
  return read.catch((error: NodeJS.ErrnoException) => {
    // Under a file: `refs/heads` is one in a repository that keeps its branches in a reftable.
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
    throw error;
  });
}

/** Rewritten with every change of a branch or HEAD, in a repository that has a reftable. */
async function reftableState(directory: string): Promise<number | undefined> {
  return (await whenPresent(stat(path.join(directory, 'reftable', 'tables.list'))))?.mtimeMs;
}

/** Moves with a commit, a checkout or `git add`; undefined outside Git. */
async function readGitState(root: string): Promise<string | undefined> {
  const directory = await gitDirectory(root);
  if (!directory) return undefined;
  const [head, index, common] = await Promise.all([
    readFile(path.join(directory, 'HEAD'), 'utf8'),
    // Missing until something is added to a new repository.
    whenPresent(stat(path.join(directory, 'index'))),
    whenPresent(readFile(path.join(directory, 'commondir'), 'utf8')),
  ]);
  // HEAD names its branch, and a commit moves only that. A linked worktree shares its branches.
  const branch = /^ref: (.+)$/m.exec(head)?.[1].trim();
  const refs = common ? path.resolve(directory, common.trim()) : directory;
  const [commit, packed, ...reftables] = await Promise.all([
    branch ? whenPresent(readFile(path.join(refs, branch), 'utf8')) : undefined,
    whenPresent(stat(path.join(refs, 'packed-refs'))),
    reftableState(directory),
    reftableState(refs),
  ]);
  const files = [index?.mtimeMs, index?.size, packed?.mtimeMs, ...reftables];
  return JSON.stringify([directory, head, commit, ...files]);
}

/** One delta for several steps in a row, without paths that came and went again. */
function composeSteps(steps: readonly WorkspaceIndexDelta[]): WorkspaceIndexDelta {
  const added = new Set<string>();
  const removed = new Set<string>();
  for (const step of steps) {
    for (const entry of step.added) if (!removed.delete(entry)) added.add(entry);
    for (const entry of step.removed) if (!added.delete(entry)) removed.add(entry);
  }
  return { from: steps[0].from, added: [...added].sort(), removed: [...removed].sort() };
}

function answer(held: HeldIndex, request: NodeFsIndexParams): WorkspaceIndexResult {
  const { revision, source, truncated } = held;
  const base = { revision, source, truncated };
  if (request.summary) return base;
  if (request.since === revision)
    return { ...base, delta: { from: revision, added: [], removed: [] } };
  // The latest step from it: a list that went back to an earlier state has two.
  const at = held.steps.map((step) => step.from).lastIndexOf(request.since ?? '');
  if (at >= 0) {
    const delta = composeSteps(held.steps.slice(at));
    if (delta.added.length + delta.removed.length < held.paths.length) return { ...base, delta };
  }
  return { ...base, full: held.paths };
}

/** The held lists of this process, most recently read last. */
export class WorkspaceIndexer {
  private readonly held = new Map<string, HeldIndex>();
  private readonly running = new Map<string, Promise<HeldIndex>>();
  /** Lists run, for proofs that a read ran none. */
  listed = 0;

  async read(request: NodeFsIndexParams): Promise<WorkspaceIndexResult> {
    const root = path.resolve(expandTilde(request.root));
    const id = JSON.stringify([root, request.taskDir ?? '']);
    const held = this.held.get(id);
    if (held && (await this.stillHolds(root, held, request))) {
      this.keep(id, held);
      return answer(held, request);
    }
    // One listing at a time; a caller that saw a later change needs one that starts after it.
    // Its failure is its own caller's.
    const list = () => this.list(id, root, request);
    const next = this.running.get(id)?.then(list, list) ?? list();
    this.running.set(id, next);
    try {
      return answer(await next, request);
    } finally {
      if (this.running.get(id) === next) this.running.delete(id);
    }
  }

  private async stillHolds(root: string, held: HeldIndex, request: NodeFsIndexParams) {
    if (request.accept !== undefined) return request.accept === held.revision;
    if (!request.unwatched || Date.now() - held.listedAt > UNWATCHED_MAX_AGE_MS) return false;
    return held.gitState === (await readGitState(root));
  }

  private keep(id: string, held: HeldIndex): void {
    this.held.delete(id);
    this.held.set(id, held);
    if (this.held.size > HELD_WORKSPACES) this.held.delete(this.held.keys().next().value!);
  }

  private async list(id: string, root: string, request: NodeFsIndexParams): Promise<HeldIndex> {
    const gitState = request.unwatched ? await readGitState(root) : undefined;
    this.listed++;
    const listing = await listWorkspace(root, request.taskDir);
    const listedAt = Date.now();
    const revision = createHash('sha256')
      .update(listing.paths.join('\0'))
      .digest('hex')
      .slice(0, 32);
    const previous = this.held.get(id);
    const steps = previous?.steps ?? [];
    const next: HeldIndex = {
      ...listing,
      // The same strings again would double what an unchanged list holds.
      ...(previous?.revision === revision ? { paths: previous.paths } : {}),
      revision,
      listedAt,
      gitState,
      steps:
        previous && previous.revision !== revision
          ? [
              ...steps,
              { from: previous.revision, ...diffSortedPaths(previous.paths, listing.paths) },
            ].slice(1 - HELD_REVISIONS)
          : steps,
    };
    this.keep(id, next);
    return next;
  }
}
