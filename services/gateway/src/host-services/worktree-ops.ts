// host-services/worktree-ops.ts — the commands `fleet.worktrees.prune` runs on the gateway host:
// git worktree listing, status and removal (never --force), and the live process directories.
import type { ExecResult } from '@farmslot/protocol';

import { execFileArgv } from '../core/exec.js';
import { GatewayMethodError } from '../core/method-error.js';

const GIT_TIMEOUT_MS = 30_000;

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execFileArgv(['git', '-C', cwd, ...args], { timeout: GIT_TIMEOUT_MS });
  if (result.exitCode !== 0)
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      `git ${args[0]} failed in ${cwd}: ${result.stderr.trim() || result.exitCode}`,
      { userAction: 'Pass --repo with a checkout of the repository whose worktrees to prune.' },
    );
  return result.stdout;
}

/** Working directories of every process this user runs: tmux pane shells, sessions, editors. */
export async function liveProcessCwds(): Promise<string[]> {
  const result = await execFileArgv(['lsof', '-a', '-d', 'cwd', '-F', 'n', '-w'], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.exitCode !== 0)
    throw new GatewayMethodError(
      'UNAVAILABLE',
      `Refusing to prune: cannot list live process directories (lsof exit ${result.exitCode}).`,
    );
  return result.stdout
    .split('\n')
    .filter((line) => line.startsWith('n/'))
    .map((line) => line.slice(1));
}

export const gitWorktreeList = (cwd: string) => git(cwd, ['worktree', 'list', '--porcelain']);

/** `git status --porcelain` of one worktree: tracked and untracked changes, ignored files not. */
export const gitWorktreeStatus = (worktree: string): Promise<ExecResult> =>
  execFileArgv(['git', '-C', worktree, 'status', '--porcelain'], { timeout: GIT_TIMEOUT_MS });

/** Without --force: git refuses a worktree that is locked or has changes. */
export const gitWorktreeRemove = (primary: string, worktree: string): Promise<ExecResult> =>
  execFileArgv(['git', '-C', primary, 'worktree', 'remove', worktree], {
    timeout: GIT_TIMEOUT_MS,
  });

/**
 * A git checkout nested below the worktree (a clone under an ignored path, a submodule), or null.
 * Ignored files go with the worktree, so a nested clone's unpushed commits would too.
 * node_modules is skipped: package managers never keep a checkout there that holds work.
 */
export async function nestedGitCheckout(worktree: string): Promise<string | null> {
  const result = await execFileArgv(
    [
      'find',
      worktree,
      '(',
      '-name',
      'node_modules',
      '-o',
      '-path',
      `${worktree}/.git`,
      ')',
      '-prune',
      '-o',
      '-name',
      '.git',
      '-print',
      '-quit',
    ],
    { timeout: GIT_TIMEOUT_MS },
  );
  if (result.exitCode !== 0) return `${worktree} (scan failed, exit ${result.exitCode})`;
  return result.stdout.trim() || null;
}
