// What the checkout holding a task says about its commits. Reads only; never fetches.
import { spawnSync } from 'node:child_process';

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface TaskGit {
  root: string | null;
  branch: string | null;
  baseSha: string | null;
  headSha: string | null;
  missingData: string[];
}

/** One Git command's output, or null when it fails: no checkout, no origin/HEAD, detached HEAD. */
function git(cwd: string, args: readonly string[]): string | null {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
  );
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    // A partial clone must not fetch a missing object, and nothing may wait for a password.
    env: { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
    maxBuffer: 64 * 1024 * 1024,
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

const commit = (value: string | null) => (value && COMMIT.test(value) ? value : null);

export function readTaskGit(taskDir: string, finishedAt: string): TaskGit {
  const root = git(taskDir, ['rev-parse', '--show-toplevel']);
  const head = root && commit(git(root, ['rev-parse', '--verify', 'HEAD^{commit}']));
  if (!root || !head)
    return { root, branch: null, baseSha: null, headSha: null, missingData: ['git-unavailable'] };
  const committedAt = Number(git(root, ['show', '-s', '--format=%ct', head])) * 1000;
  // Work committed after the task ended is not the task's: its branch and base may differ too.
  if (!(committedAt <= Date.parse(finishedAt)))
    return { root, branch: null, baseSha: null, headSha: null, missingData: ['git-moved'] };
  const baseSha = commit(git(root, ['merge-base', head, 'refs/remotes/origin/HEAD']));
  const changes = git(root, [
    'status',
    '--porcelain',
    '--untracked-files=normal',
    '--',
    ':/',
    ':(exclude,top)temp/tasks',
  ]);
  return {
    root,
    branch: git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    baseSha,
    headSha: changes === '' ? head : null,
    missingData: [...(baseSha ? [] : ['git-base']), ...(changes === '' ? [] : ['git-dirty'])],
  };
}
