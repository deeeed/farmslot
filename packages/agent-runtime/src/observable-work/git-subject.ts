import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { invalid } from './errors.js';

// The repository and commit a command ran against, read from Git itself and nothing else.

export interface GitSubject {
  /** `owner/name` from the origin remote, else the top-level directory's name. */
  repo: string;
  /** The full commit hash of HEAD. */
  revision: string;
  /** Tracked files differed from HEAD, so the run did not test exactly `revision`. */
  dirty: boolean;
}

function git(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: 30_000 });
  if (result.error) throw invalid(`git ${args[0]} failed: ${result.error.message}`);
  return result;
}

/** `owner/name` of a GitHub-style remote URL (scp, ssh or https form), else undefined. */
export function repoNameOfRemote(url: string): string | undefined {
  const match = /[:/]([^/:\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(url.trim());
  return match?.[1];
}

/** The subject of the worktree at `cwd`, or an error naming what is missing. */
export function readGitSubject(cwd: string, env: NodeJS.ProcessEnv = process.env): GitSubject {
  // An inherited GIT_DIR or GIT_WORK_TREE would name another checkout.
  const gitEnv = Object.fromEntries(
    Object.entries(env).filter(([name]) => !name.startsWith('GIT_')),
  );
  const head = git(['rev-parse', '--show-toplevel', 'HEAD'], cwd, gitEnv);
  const [top, revision] = head.stdout.split('\n');
  if (head.status !== 0 || !top || !revision || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision))
    throw invalid(`${cwd} is not a Git worktree with a commit; commit first, then prove`);
  const status = git(['status', '--porcelain', '--untracked-files=no'], cwd, gitEnv);
  if (status.status !== 0) throw invalid(`git status failed: ${status.stderr.trim()}`);
  const remote = git(['config', '--get', 'remote.origin.url'], cwd, gitEnv);
  const repo = (remote.status === 0 && repoNameOfRemote(remote.stdout)) || path.basename(top);
  return { repo, revision, dirty: status.stdout.trim() !== '' };
}
