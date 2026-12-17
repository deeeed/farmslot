// Git primitives shared by guarded branch maintenance and operator-directed pushes. Internal:
// task-init/index.ts re-exports branch-update.ts, which re-exports only the refusal type and
// branch normalization from here.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  GIT_PUSH_TIMEOUT_SETTING,
  gitPushTimeoutError,
  gitPushTimeoutMs,
  withFarmGitArgv,
} from '../../scripts/farm-git.cjs';
import { gitDiffArgs } from '../../scripts/git-diff.cjs';

export class BranchMaintenanceRefusal extends Error {
  constructor(
    public readonly code: string,
    cause?: unknown,
    paths?: string[],
  ) {
    super(`Branch maintenance refused: ${code}${paths?.length ? `: ${paths.join(', ')}` : ''}`, {
      cause,
    });
  }
}

export function refuse(code: string): never {
  throw new BranchMaintenanceRefusal(code);
}
export const sha = (value: string): string =>
  /^[a-f0-9]{40}$/i.test(value) ? value : refuse('INVALID_COMMIT');

export function normalizeMaintenanceBranch(value: string): string {
  return value.replace(/^(?:refs\/remotes\/origin\/|refs\/heads\/|origin\/)/, '');
}

export function git(
  repo: string,
  args: string[],
  input?: string,
  authorEnv?: NodeJS.ProcessEnv,
): string {
  const push = args[0] === 'push';
  const timeout = push ? gitPushTimeoutMs(process.env[GIT_PUSH_TIMEOUT_SETTING]) : 0;
  const argv = push
    ? [
        process.execPath,
        fileURLToPath(new URL('../../scripts/farm-git.cjs', import.meta.url)),
        ...args,
      ]
    : args[0] === 'fetch'
      ? withFarmGitArgv(['git', ...args])
      : ['git', ...(args[0] === 'diff' ? gitDiffArgs(args.slice(1)) : args)];
  try {
    return execFileSync(argv[0], argv.slice(1), {
      cwd: repo,
      ...(authorEnv ? { env: { ...process.env, ...authorEnv } } : {}),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      input,
      maxBuffer: 16 * 1024 * 1024,
    }).trimEnd();
  } catch (error) {
    if (push && (error as { status?: number }).status === 124) throw gitPushTimeoutError(timeout);
    throw error;
  }
}

export function ancestor(repo: string, left: string, right: string): boolean {
  try {
    git(repo, ['merge-base', '--is-ancestor', sha(left), sha(right)]);
    return true;
  } catch (error) {
    if ((error as { status?: number }).status === 1) return false;
    throw error;
  }
}

/** Fetch the named origin heads, each once. */
export function fetchHeads(repo: string, ...names: string[]): void {
  const heads = [...new Set(names)];
  for (const value of heads) git(repo, ['check-ref-format', `refs/heads/${value}`]);
  try {
    git(repo, [
      'fetch',
      'origin',
      ...heads.map((value) => `+refs/heads/${value}:refs/remotes/origin/${value}`),
    ]);
  } catch (error) {
    throw new BranchMaintenanceRefusal('FETCH_FAILED', error);
  }
}

export function ref(repo: string, branch: string): string {
  return sha(git(repo, ['rev-parse', `refs/remotes/origin/${branch}`]).trim());
}
