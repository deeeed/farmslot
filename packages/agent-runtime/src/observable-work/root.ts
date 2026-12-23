import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { invalid } from './errors.js';

// Observable Work Spec v1 §3.1: exactly one collection root, never a search.

export interface WorkRootOptions {
  root?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}
export interface WorkRoot {
  path: string;
  source: 'argument' | 'environment' | 'git';
}

function explicitRoot(value: string, source: string): string {
  if (!path.isAbsolute(value) || value.includes('\0'))
    throw invalid(`${source} must be an absolute path, got ${JSON.stringify(value)}`);
  return path.resolve(value);
}

/** One `git rev-parse` answer as raw bytes: a path need not be valid UTF-8. */
function gitPath(flag: string, cwd: string, env: NodeJS.ProcessEnv): Buffer {
  let output: Buffer;
  try {
    output = execFileSync('git', ['rev-parse', flag], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    throw invalid(
      `No work root: ${cwd} is not a trusted Git worktree. Pass an absolute --root or set OBSERVABLE_WORK_ROOT (${error instanceof Error ? error.message.split('\n')[1] || error.message.split('\n')[0] : String(error)})`,
    );
  }
  const end = output.at(-1) === 0x0a ? output.length - 1 : output.length;
  return realpathSync.native(output.subarray(0, end), { encoding: 'buffer' });
}

export function resolveWorkRoot(options: WorkRootOptions = {}): WorkRoot {
  const env = options.env ?? process.env;
  if (options.root !== undefined)
    return { path: explicitRoot(options.root, '--root'), source: 'argument' };
  if (env.OBSERVABLE_WORK_ROOT !== undefined)
    return {
      path: explicitRoot(env.OBSERVABLE_WORK_ROOT, 'OBSERVABLE_WORK_ROOT'),
      source: 'environment',
    };
  const cwd = options.cwd ?? process.cwd();
  // An inherited GIT_DIR or GIT_WORK_TREE would name another checkout.
  const gitEnv = Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith('GIT_')),
  );
  const topLevel = gitPath('--show-toplevel', cwd, gitEnv);
  const gitDir = gitPath('--absolute-git-dir', cwd, gitEnv);
  return { path: worktreeWorkRoot(topLevel, gitDir, env), source: 'git' };
}

/** The root of one worktree, from its real top-level and Git directory paths as raw bytes. */
export function worktreeWorkRoot(
  topLevel: Uint8Array,
  gitDir: Uint8Array,
  env: NodeJS.ProcessEnv,
): string {
  const key = createHash('sha256').update(topLevel).update('\0').update(gitDir).digest('hex');
  return path.join(stateDirectory(env), 'observable-work', 'v1', key);
}

/** The root of one native chat session, which no other session of its worktree writes to. */
export function sessionWorkRoot(sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(stateDirectory(env), 'observable-work', 'v1', 'sessions', sessionId);
}

function stateDirectory(env: NodeJS.ProcessEnv): string {
  const home = env.HOME && path.isAbsolute(env.HOME) ? env.HOME : homedir();
  // XDG: a relative value is invalid and ignored.
  return env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME)
    ? env.XDG_STATE_HOME
    : path.join(home, '.local', 'state');
}

const storeName = (kind: 'state' | 'root', location: string) =>
  createHash('sha256').update(`${kind}\0${location}`).digest('hex').slice(0, 16);

/** Names, without its path, the collection a process with `env` reports to from any worktree. */
export function workStoreId(env: NodeJS.ProcessEnv): string {
  const { OBSERVABLE_WORK_ROOT: explicit } = env;
  return explicit === undefined ? worktreeStoreId(env) : storeName('root', explicit);
}

/** The same name for a reader of worktree roots, whatever explicit root it inherited. */
export const worktreeStoreId = (env: NodeJS.ProcessEnv = process.env): string =>
  storeName('state', stateDirectory(env));
