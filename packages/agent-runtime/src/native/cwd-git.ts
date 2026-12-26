// Repo and branch of a session's working directory, read by the host that owns the directory.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { NativeSessionCwdGit } from '@farmslot/protocol';

/** In a chat worktree's own Git directory, so it goes when the worktree is removed. */
export const WORKTREE_SOURCE_FILE = 'farmslot-source';

/** The folder a chat worktree was made from, given its Git directory. */
export async function readWorktreeSource(gitDir: string): Promise<string | undefined> {
  return readFile(path.join(gitDir, WORKTREE_SOURCE_FILE), 'utf8').catch((error: unknown) => {
    // Every checkout but a chat worktree has no such file.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
}

const TTL_MS = 15_000;
const GIT_TIMEOUT_MS = 1_000;
const MAX_ENTRIES = 2_048;
/** Directories probed at once; a cold list of many checkouts queues instead of forking a burst. */
const MAX_CONCURRENT = 4;

/** `owner/repo` from scp-like (`git@host:o/r.git`, `host-alias:o/r`) and URL remotes. */
export function repoFromRemoteUrl(url: string): string | undefined {
  const trimmed = url.trim();
  let remotePath: string | undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) {
    try {
      remotePath = new URL(trimmed).pathname;
    } catch {
      // A remote git cannot parse as a URL names no repository; the folder name stands in.
      return undefined;
    }
  } else {
    // scp-like syntax: the first colon comes before any slash. Local paths have no host part.
    const colon = trimmed.indexOf(':');
    const slash = trimmed.indexOf('/');
    if (colon > 0 && (slash < 0 || colon < slash)) remotePath = trimmed.slice(colon + 1);
  }
  const segments = remotePath
    ?.replace(/\.git\/*$/u, '')
    .split('/')
    .filter(Boolean);
  return segments?.length ? segments.join('/') : undefined;
}

/** Main checkout folder of a (possibly linked-worktree) git common dir; bare repos drop `.git`. */
export function repoFromCommonDir(commonDir: string): string | undefined {
  const resolved = path.resolve(commonDir);
  const name =
    path.basename(resolved) === '.git'
      ? path.basename(path.dirname(resolved))
      : path.basename(resolved).replace(/\.git$/u, '');
  return name || undefined;
}

function git(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      {
        timeout: GIT_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
      },
      // Non-git, deleted or unreadable directories, and a missing origin, all mean "unknown".
      (error, stdout) => resolve(error ? undefined : stdout.trim() || undefined),
    );
  });
}

async function detect(cwd: string): Promise<NativeSessionCwdGit | undefined> {
  // One rev-parse answers common dir and branch together; an unborn HEAD fails it.
  const [head, origin] = await Promise.all([
    git(cwd, [
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
      '--git-dir',
      '--abbrev-ref',
      'HEAD',
    ]),
    git(cwd, ['remote', 'get-url', 'origin']),
  ]);
  const lines = head?.split('\n') ?? [];
  let commonDir: string | undefined = lines[0];
  const gitDir = lines[1];
  let branch: string | undefined = lines[2];
  if (!commonDir) {
    commonDir = await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (!commonDir) return undefined;
    branch = await git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  } else if (branch === 'HEAD') {
    // `--abbrev-ref` prints HEAD itself when detached; the short SHA names that commit.
    branch = await git(cwd, ['rev-parse', '--short', 'HEAD']);
  }
  const repo = (origin && repoFromRemoteUrl(origin)) ?? repoFromCommonDir(commonDir);
  const source = gitDir && gitDir !== commonDir ? await readWorktreeSource(gitDir) : undefined;
  return repo || branch
    ? { ...(repo ? { repo } : {}), ...(branch ? { branch } : {}), ...(source ? { source } : {}) }
    : undefined;
}

/** Runs at most `max` tasks at once; a finished task hands its slot straight to the next waiter. */
export function limiter(max: number): <T>(run: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async (run) => {
    if (active < max) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

const limited = limiter(MAX_CONCURRENT);

interface Entry {
  checkedAt: number;
  value?: NativeSessionCwdGit;
  pending?: Promise<NativeSessionCwdGit | undefined>;
}

/**
 * One bounded detection per directory. A known directory answers from cache at once and a stale
 * entry refreshes in the background; only a directory never seen waits for its first read.
 */
export class CwdGitCache {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = TTL_MS,
  ) {}

  /** Rows from older or partial hosts may lack a cwd; those have no git identity. */
  read(cwd: unknown): Promise<NativeSessionCwdGit | undefined> {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return Promise.resolve(undefined);
    const entry = this.entries.get(cwd);
    if (!entry) return this.refresh(cwd, { checkedAt: -Infinity });
    if (!entry.pending && this.now() - entry.checkedAt > this.ttlMs) void this.refresh(cwd, entry);
    return entry.checkedAt === -Infinity && entry.pending
      ? entry.pending
      : Promise.resolve(entry.value);
  }

  private refresh(cwd: string, entry: Entry): Promise<NativeSessionCwdGit | undefined> {
    // Map order is recency order, so the least recently refreshed directory is evicted first.
    this.entries.delete(cwd);
    this.entries.set(cwd, entry);
    const oldest = this.entries.keys().next();
    if (this.entries.size > MAX_ENTRIES && !oldest.done) this.entries.delete(oldest.value);
    entry.pending = limited(() => detect(cwd)).then((value) => {
      entry.value = value;
      entry.checkedAt = this.now();
      entry.pending = undefined;
      return value;
    });
    return entry.pending;
  }
}

const cache = new CwdGitCache();

/** Adds `cwdGit` to session rows; rows sharing a directory share one detection. */
export async function withCwdGit<T extends { cwd: string }>(
  rows: readonly T[],
): Promise<Array<T & { cwdGit?: NativeSessionCwdGit }>> {
  const found = await Promise.all(rows.map((row) => cache.read(row.cwd)));
  return rows.map((row, i) => {
    const cwdGit = found[i];
    return cwdGit ? { ...row, cwdGit } : row;
  });
}
