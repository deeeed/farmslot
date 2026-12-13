// git-read — the harness's read-only Git: every command runs with the farm's
// settings (no automatic gc or maintenance, no hooks or fsmonitor, no optional
// index locks), facts that cannot change within a command are read once, and
// HEAD comes from the repository's files when they answer it.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  currentSourceWitness,
  preparedMetadataValue,
  sourceGitRoot,
  sourceWitnessReuseActive,
} from '@farmslot/recipe-runner';

import { countCallWork } from './call-timings.js';

// The farm's Git rules (the gateway's farm-git and review-workspace inspection apply them too).
const FARM_GIT_CONFIG = [
  'gc.auto=0',
  'maintenance.auto=false',
  'core.hooksPath=/dev/null',
  'core.fsmonitor=false',
];

export function gitReadArgs(args: readonly string[]): string[] {
  return [...FARM_GIT_CONFIG.flatMap((setting) => ['-c', setting]), ...args];
}

export function gitReadEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, GIT_OPTIONAL_LOCKS: '0' };
}

/** Run one read-only Git command in `cwd`; throws like execFileSync on a non-zero exit. */
export function readGit(cwd: string, args: readonly string[]): Buffer {
  countCallWork('git');
  return execFileSync('git', gitReadArgs(args), {
    cwd,
    env: gitReadEnv(),
    encoding: 'buffer',
    maxBuffer: 128 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/** Git's answer to whether one commit is an ancestor of another; `status` 1 means it is not. */
export interface GitAncestry {
  ancestor: boolean;
  status: number | null;
  detail: string;
  /** The repository is shallow, so a negative answer may only mean the history stops early. */
  shallow: boolean;
}

/**
 * Whether `ancestor` is reachable from `descendant` in the repository at `root`. Only a confirmed
 * ancestry is reused, bound to both commits, the prepared HEAD/ref/config state and the shallow
 * boundary; a negative or failed answer is asked again on every call.
 */
export function gitAncestry(root: string, ancestor: string, descendant: string): GitAncestry {
  const boundary = shallowBoundary(root);
  const shallow = boundary.trim().length > 0;
  return preparedMetadataValue(
    root,
    {
      kind: 'git-ancestry',
      ancestor,
      descendant,
      shallow: createHash('sha256').update(boundary).digest('hex'),
    },
    () => freshGitAncestry(root, ancestor, descendant, shallow),
    (value): GitAncestry | undefined =>
      typeof value === 'object' && value !== null && 'ancestor' in value && value.ancestor === true
        ? { ancestor: true, status: 0, detail: '', shallow }
        : undefined,
  );
}

function freshGitAncestry(
  root: string,
  ancestor: string,
  descendant: string,
  shallow: boolean,
): GitAncestry {
  countCallWork('git');
  const result = spawnSync(
    'git',
    gitReadArgs(['merge-base', '--is-ancestor', ancestor, descendant]),
    { cwd: root, env: gitReadEnv(), encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] },
  );
  if (result.status === 0) return { ancestor: true, status: 0, detail: '', shallow };
  return {
    ancestor: false,
    status: result.status,
    detail: result.error?.message ?? result.stderr?.trim() ?? '',
    shallow,
  };
}

/** The shallow commit list of the repository holding `root`, read from its files. */
function shallowBoundary(root: string): string {
  const topLevel = sourceGitRoot(root);
  const gitDir = topLevel ? repositoryDir(topLevel) : undefined;
  if (!gitDir) return '';
  const commonDir = readText(path.join(gitDir, 'commondir'))?.trim();
  return readText(path.join(commonDir ? path.resolve(gitDir, commonDir) : gitDir, 'shallow')) ?? '';
}

const topLevels = new Map<string, string | null>();

/** The real path of the Git work tree `dir` is in, or undefined outside one; read once per process. */
export function gitTopLevel(dir: string): string | undefined {
  const key = path.resolve(dir);
  if (
    sourceWitnessReuseActive() &&
    !process.env.GIT_DIR &&
    !process.env.GIT_WORK_TREE &&
    !process.env.GIT_COMMON_DIR
  )
    return sourceGitRoot(key);
  if (!topLevels.has(key)) {
    let topLevel: string | null = null;
    try {
      const output = readGit(key, ['rev-parse', '--show-toplevel']).toString('utf8').trim();
      topLevel = output ? fs.realpathSync(output) : null;
    } catch (error) {
      // Not inside a work tree (git exits 128), or no git at all: the directory answers for itself.
      if (!isGitRefusal(error)) throw error;
    }
    topLevels.set(key, topLevel);
  }
  return topLevels.get(key) ?? undefined;
}

const origins = new Map<string, string>();

/** The origin URL, bound to prepared inputs or cached per process outside execution. */
export function gitOriginUrl(dir: string): string {
  const key = path.resolve(dir);
  return preparedMetadataValue(
    key,
    { kind: 'git-origin' },
    () => freshGitOriginUrl(key),
    (value) => (typeof value === 'string' ? value : undefined),
  );
}

function freshGitOriginUrl(key: string): string {
  if (currentSourceWitness() || !origins.has(key)) {
    let origin = '';
    try {
      origin = readGit(key, ['config', '--get', 'remote.origin.url']).toString('utf8').trim();
    } catch (error) {
      // No origin (git config exits 1), not a checkout, or no git: only the file checks apply.
      if (!isGitRefusal(error)) throw error;
    }
    origins.set(key, origin);
  }
  return origins.get(key) ?? '';
}

function isGitRefusal(error: unknown): boolean {
  const { status, code } = error as { status?: number | null; code?: string };
  return typeof status === 'number' || code === 'ENOENT';
}

/**
 * The commit HEAD names, read from the repository's files: a detached HEAD, or a
 * branch's loose or packed ref. Undefined when the files do not answer it (an
 * unborn branch, a symbolic ref chain, another ref store); `git rev-parse` decides then.
 */
export function readHeadCommit(topLevel: string): string | undefined {
  if (process.env.GIT_COMMON_DIR) return undefined;
  const gitDir = repositoryDir(topLevel);
  if (!gitDir) return undefined;
  const commonDir = readText(path.join(gitDir, 'commondir'));
  const shared = process.env.GIT_COMMON_DIR
    ? path.resolve(topLevel, process.env.GIT_COMMON_DIR)
    : commonDir
      ? path.resolve(gitDir, commonDir.trim())
      : gitDir;
  const head = readText(path.join(gitDir, 'HEAD'))?.trim();
  if (!head) return undefined;
  if (!head.startsWith('ref: ')) return isCommitId(head) ? head : undefined;
  const ref = head.slice('ref: '.length).trim();
  if (!ref.startsWith('refs/') || ref.split('/').includes('..')) return undefined;
  for (const dir of [gitDir, shared]) {
    const loose = readText(path.join(dir, ref))?.trim();
    if (loose !== undefined) return isCommitId(loose) ? loose : undefined;
  }
  const packed = readText(path.join(shared, 'packed-refs'));
  for (const line of packed?.split('\n') ?? []) {
    const [id, name] = line.trim().split(' ');
    if (name === ref) return id && isCommitId(id) ? id : undefined;
  }
  return undefined;
}

/** Prepared runner identity; unsupported ref stores keep Git's verified answer. */
export function preparedHeadCommit(directory: string): string | undefined {
  const known = sourceGitRoot(directory);
  if (!known && !process.env.GIT_DIR && !process.env.GIT_WORK_TREE && !process.env.GIT_COMMON_DIR)
    return undefined;
  const result = preparedMetadataValue(
    directory,
    { kind: 'head-commit' },
    () => {
      const root = gitTopLevel(directory);
      if (!root) return null;
      const head = readHeadCommit(root);
      if (head) return head;
      try {
        return readGit(directory, ['rev-parse', '--verify', 'HEAD']).toString('utf8').trim();
      } catch (error) {
        if (isGitRefusal(error)) return null;
        throw error;
      }
    },
    (value) => (value === null || typeof value === 'string' ? value : undefined),
  );
  return result ?? undefined;
}

function repositoryDir(topLevel: string): string | undefined {
  if (process.env.GIT_DIR) return path.resolve(topLevel, process.env.GIT_DIR);
  const dotGit = path.join(topLevel, '.git');
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dotGit);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (stat.isDirectory()) return dotGit;
  // A linked worktree or submodule: `.git` is a file naming the repository directory.
  const pointer = readText(dotGit)
    ?.match(/^gitdir: (.+)$/mu)?.[1]
    ?.trim();
  return pointer ? path.resolve(topLevel, pointer) : undefined;
}

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return undefined;
    throw error;
  }
}

function isCommitId(value: string): boolean {
  return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value);
}
