// Isolated Git worktrees on the host that runs the sessions: one primitive for PR repairs and chats.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  DISK_GB,
  formatDiskBytes,
  type NativeSessionCreateParams,
  type NativeSessionInfo,
  type NativeSessionWorktree,
} from '@farmslot/protocol';
import { collectDiskVolumes } from '@farmslot/protocol/node/disk-volumes';

import { isWithin } from '../execution-template/bundled-catalog.js';

import type { NativeSessionClient } from './client.js';
import { limiter, readWorktreeSource, WORKTREE_SOURCE_FILE } from './cwd-git.js';
import { NativeSessionMethodError } from './method-error.js';
import { privateRootDirectory } from './storage.js';
import { git } from './workspace.js';

/** A checkout of a large repository takes far longer than a read. */
const WORKTREE_GIT_TIMEOUT_MS = 120_000;
/** The longest a chat's worktree takes, on top of its start: one fetch and one checkout. */
export const NATIVE_WORKTREE_CREATE_MS = 2 * WORKTREE_GIT_TIMEOUT_MS;
/** Chat worktrees one host keeps, and the free space it keeps besides them. */
export const NATIVE_WORKTREES_KEPT = 20;
export const NATIVE_WORKTREE_FREE_BYTES = 10 * DISK_GB;
/** Folder, in a host's state directory, that holds its chat worktrees. */
export const NATIVE_WORKTREES_DIR = 'chat-worktrees';

export interface NativeWorktreeLimits {
  maxCount: number;
  minFreeBytes: number;
}

/** Git with hooks off and room for a large checkout; a failure says what Git said. */
async function worktreeGit(cwd: string, args: string[]): Promise<string> {
  try {
    const output = await git(
      cwd,
      ['-c', 'core.hooksPath=/dev/null', ...args],
      undefined,
      { GIT_TERMINAL_PROMPT: '0' },
      undefined,
      WORKTREE_GIT_TIMEOUT_MS,
    );
    return output.trim();
  } catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr !== 'string' || !stderr.trim()) throw error;
    throw new Error(stderr.trim(), { cause: error });
  }
}

export async function measureDirectoryBytes(dirPath: string): Promise<number> {
  if (!existsSync(dirPath)) return 0;
  let total = 0;
  const entries = await readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      total += await measureDirectoryBytes(full);
    } else if (entry.isFile()) {
      const info = await lstat(full);
      total += info.size;
    }
  }
  return total;
}

export interface AddWorktreeInput {
  repoPath: string;
  checkoutPath: string;
  /** Commit or ref to check out. */
  target: string;
  /** Existing branch to check out in place of `target`; without one, `target` is detached. */
  branch?: string;
  /** Fetched before `target` is resolved. */
  fetch?: { remote: string; ref: string };
  /** Adds what the checkout needs before it is measured. */
  prepare?: (checkoutPath: string) => Promise<void>;
  /** Refuses the finished worktree when `retainedBytes` and its own size exceed `maxBytes`. */
  diskBudget?: { retainedBytes: number; maxBytes: number };
}

/**
 * Adds a worktree sharing the repository's object store. The caller removes `checkoutPath` when
 * this fails: only it knows what else is around the checkout.
 */
export async function addWorktree(
  input: AddWorktreeInput,
): Promise<{ headSha: string; diskBytes?: number }> {
  const { repoPath, checkoutPath, target, branch, fetch, diskBudget } = input;
  if (fetch) await worktreeGit(repoPath, ['fetch', fetch.remote, fetch.ref]);
  await mkdir(path.dirname(checkoutPath), { recursive: true });
  await worktreeGit(repoPath, [
    'worktree',
    'add',
    ...(branch ? [checkoutPath, branch] : ['--detach', checkoutPath, target]),
  ]);
  const headSha = await worktreeGit(checkoutPath, ['rev-parse', 'HEAD']);
  await input.prepare?.(checkoutPath);
  if (!diskBudget) return { headSha };
  const diskBytes = await measureDirectoryBytes(path.dirname(checkoutPath));
  const used = diskBudget.retainedBytes + diskBytes;
  if (used > diskBudget.maxBytes)
    throw new Error(
      `DISK_BUDGET_CAP: Materialized worktree exceeded disk budget (${used} > ${diskBudget.maxBytes} bytes)`,
    );
  return { headSha, diskBytes };
}

const invalid = (message: string) => new NativeSessionMethodError('INVALID_PARAMS', message);

/** Reads `workspace` from request parameters. */
export function parseSessionWorktree(value: unknown): NativeSessionWorktree | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw invalid('workspace must be an object with an optional base and branch');
  const parsed: NativeSessionWorktree = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key !== 'base' && key !== 'branch') throw invalid(`Unknown workspace option: ${key}`);
    if (entry === undefined) continue;
    if (typeof entry !== 'string' || !entry.trim())
      throw invalid(`workspace.${key} must be a nonempty string`);
    parsed[key] = entry.trim();
  }
  return parsed;
}

/** The remote branch `base` names, when its first part is one of the repository's remotes. */
async function remoteBase(repo: string, base: string) {
  const remotes = (await git(repo, ['remote'])).split('\n').filter(Boolean);
  const remote = remotes.find((name) => base.startsWith(`${name}/`));
  return remote ? { remote, ref: base.slice(remote.length + 1) } : undefined;
}

/** The commit `base` names, fetched when it is a remote branch, else the current one. */
async function baseCommit(repo: string, base: string | undefined): Promise<string> {
  const resolve = async (name: string) =>
    (
      await git(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{commit}`])
    ).trim();
  const remote = base ? await remoteBase(repo, base) : undefined;
  if (!remote)
    return resolve(base ?? 'HEAD').catch(() => {
      throw invalid(base ? `No such branch or commit: ${base}` : 'This repository has no commit');
    });
  // Into a ref of its own: the clone's refspecs may leave its tracking ref where it was.
  const fetched = `refs/farmslot/worktree-base/${randomUUID()}`;
  const refspec = `+refs/heads/${remote.ref}:${fetched}`;
  try {
    await worktreeGit(repo, ['fetch', '--no-tags', remote.remote, refspec]);
  } catch (error) {
    throw invalid(`Could not fetch ${base}: ${(error as Error).message}`);
  }
  const commit = await resolve(fetched);
  await git(repo, ['update-ref', '-d', fetched]);
  return commit;
}

/** `folder` in the new checkout, or its top when an ignored or untracked folder is not in it. */
async function folderInCheckout(checkout: string, folder: string): Promise<string> {
  const inside = path.join(checkout, folder);
  if (!existsSync(inside)) return checkout;
  // On this base the folder may be a link, and a chat there would work outside its worktree.
  if (!isWithin(await realpath(checkout), await realpath(inside)))
    throw invalid(`${folder} is a link out of the repository on that base`);
  return (await lstat(inside)).isFile() ? checkout : inside;
}

async function assertRoom(root: string, limits: NativeWorktreeLimits): Promise<void> {
  const kept = existsSync(root)
    ? (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory()).length
    : 0;
  if (kept >= limits.maxCount)
    throw invalid(
      `This host already keeps ${kept} chat worktrees (limit ${limits.maxCount}). \`farmslot fleet worktrees prune --repo <path>\` lists those whose pull request is finished; \`git worktree remove <path>\` removes any other.`,
    );
  const [volume] = await collectDiskVolumes([root]);
  if (volume && volume.freeBytes < limits.minFreeBytes)
    throw invalid(
      `A new worktree needs ${formatDiskBytes(limits.minFreeBytes)} free; this host has ${formatDiskBytes(volume.freeBytes)}.`,
    );
}

export interface SessionWorktree {
  /** Where the chat starts: the folder it was asked for, in the new worktree. */
  cwd: string;
  /** Removes the worktree and its branch while neither holds anything new. */
  discard: () => Promise<void>;
}

// One at a time, so concurrent chats cannot pass the count limit together.
const oneAtATime = limiter(1);

/**
 * A new worktree of the repository around `cwd`, on its own branch. The branch and the plain
 * `git worktree` entry are what `farmslot fleet worktrees prune` reads, so it cleans these up too.
 */
export function createSessionWorktree(
  root: string,
  cwd: string,
  { base, branch = `farmslot/chat-${randomUUID().slice(0, 8)}` }: NativeSessionWorktree,
  limits: NativeWorktreeLimits = {
    maxCount: NATIVE_WORKTREES_KEPT,
    minFreeBytes: NATIVE_WORKTREE_FREE_BYTES,
  },
): Promise<SessionWorktree> {
  return oneAtATime(async () => {
    const top = await git(cwd, ['rev-parse', '--show-toplevel']).catch(() => {
      throw invalid('A new worktree needs a folder in a Git repository');
    });
    const repo = top.replace(/\n$/, '');
    const source = await realpath(cwd);
    await assertRoom(root, limits);
    await git(repo, ['check-ref-format', '--branch', branch]).catch(() => {
      throw invalid(`Not a valid branch name: ${branch}`);
    });
    const ref = `refs/heads/${branch}`;
    if ((await git(repo, ['for-each-ref', '--format=%(refname)', ref])).trim())
      throw invalid(`Branch ${branch} already exists`);
    const commit = await baseCommit(repo, base);
    const checkout = path.join(root, `${path.basename(repo)}-${randomUUID()}`);
    // Created here, only when no such branch exists, so that `discard` never deletes another one:
    // a file system that ignores case can hold it under a name the check above did not match.
    await worktreeGit(repo, ['update-ref', ref, commit, '']).catch((error: unknown) => {
      throw invalid(`Could not create branch ${branch}: ${(error as Error).message}`);
    });
    const discard = async () => {
      // Without --force: Git keeps a worktree that holds changes. The branch goes only from `commit`.
      if (existsSync(checkout)) await worktreeGit(repo, ['worktree', 'remove', checkout]);
      await worktreeGit(repo, ['update-ref', '-d', ref, commit]);
    };
    try {
      await addWorktree({ repoPath: repo, checkoutPath: checkout, target: commit, branch });
      const gitDir = await git(checkout, ['rev-parse', '--absolute-git-dir']);
      await writeFile(
        path.join(gitDir.trim(), WORKTREE_SOURCE_FILE),
        (await worktreeSource(repo)) ?? path.resolve(cwd),
      );
      const folder = path.relative(await realpath(repo), source);
      return { cwd: await folderInCheckout(checkout, folder), discard };
    } catch (error) {
      await discard().catch((cleanup: unknown) => {
        // The first error is the one to report; the leftover stays listed by `git worktree list`.
        console.warn(`Chat worktree ${checkout} was not removed:`, cleanup);
      });
      throw error;
    }
  });
}

/** A worktree made from another chat's worktree still belongs to the first one's project. */
async function worktreeSource(repo: string): Promise<string | undefined> {
  return readWorktreeSource((await git(repo, ['rev-parse', '--absolute-git-dir'])).trim());
}

/**
 * Starts a session in the folder asked for, or in a new worktree of its repository when `workspace`
 * is set. A start that failed takes its worktree back, unless a session still runs or may start there.
 */
export async function createInWorkspace(
  client: NativeSessionClient,
  owner: string,
  params: NativeSessionCreateParams,
  workspace: unknown,
  create: (params: NativeSessionCreateParams) => Promise<NativeSessionInfo>,
): Promise<NativeSessionInfo> {
  const options = parseSessionWorktree(workspace);
  if (!options) return create(params);
  if (params.resumeSessionId) throw invalid('A resumed conversation stays in its own folder');
  // The first chat can come before the host that otherwise makes its folder, private to this user.
  privateRootDirectory(client.root);
  const worktree = await createSessionWorktree(
    path.join(client.root, NATIVE_WORKTREES_DIR),
    params.cwd,
    options,
  );
  try {
    return await create({ ...params, cwd: worktree.cwd });
  } catch (error) {
    await discardUnused(client, owner, worktree);
    throw error;
  }
}

async function discardUnused(
  client: NativeSessionClient,
  owner: string,
  worktree: SessionWorktree,
): Promise<void> {
  try {
    const rows = await client.list(owner);
    const used = rows.some(
      (row) => row.cwd === worktree.cwd && !(row.state === 'failed' && row.processStopped),
    );
    if (!used) await worktree.discard();
  } catch (cleanup) {
    // The start's own error is the one to report; a kept worktree is still listed by Git.
    console.warn(`Chat worktree ${worktree.cwd} was kept after a failed start:`, cleanup);
  }
}
