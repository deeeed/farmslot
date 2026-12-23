// The checkout behind a session's Observable Work units: which root its worktree has, and the
// repository and commit a proof has to match. Read-only Git.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import { type ProofTarget, repoNameOfRemote, worktreeWorkRoot } from '../observable-work/index.js';

import { limiter } from './cwd-git.js';

const GIT_TIMEOUT_MS = 2_000;
const limited = limiter(4);

/** Raw stdout, or undefined when Git refuses: not a worktree, no commit, no origin, timed out. */
export function git(
  cwd: string,
  args: string[],
  timeout = GIT_TIMEOUT_MS,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<Buffer | undefined> {
  // An inherited GIT_DIR or GIT_WORK_TREE would name another checkout.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
  );
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', cwd, ...args],
      {
        encoding: 'buffer',
        timeout,
        killSignal: 'SIGKILL',
        env: {
          ...env,
          GIT_OPTIONAL_LOCKS: '0',
          GIT_TERMINAL_PROMPT: '0',
          // A partial clone would download what it lacks, and store it, because someone looked.
          GIT_NO_LAZY_FETCH: '1',
          ...extraEnv,
        },
      },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
  });
}

export interface WorktreeIdentity {
  /** The collection root, which may not exist yet: the worktree's, or one session's own. */
  root: string;
  /** What proofs are checked against. Absent for a session's own root outside any worktree. */
  git?: {
    topLevel: string;
    gitDir: string;
    /** Holds the repository's `config`; a linked worktree shares it. */
    commonDir: string;
  };
}

/**
 * Which work root a directory's worktree has, or undefined outside a worktree. A session's own root
 * takes its place; proofs are checked against the worktree either way.
 */
export async function worktreeIdentity(
  cwd: string,
  sessionRoot?: string,
): Promise<WorktreeIdentity | undefined> {
  const [topLevel, gitDir] = await limited(() =>
    Promise.all(
      ['--show-toplevel', '--absolute-git-dir'].map(async (flag) => {
        const output = await git(cwd, ['rev-parse', flag]);
        if (!output) return undefined;
        const end = output.at(-1) === 0x0a ? output.length - 1 : output.length;
        try {
          return await realpath(output.subarray(0, end), { encoding: 'buffer' });
        } catch {
          // The worktree was removed after Git answered; it has no units to show.
          return undefined;
        }
      }),
    ),
  );
  if (!topLevel || !gitDir) return sessionRoot ? { root: sessionRoot } : undefined;
  const ownDir = gitDir.toString();
  // Only a linked worktree has this file; the main one's Git directory is the common one.
  const link = path.join(ownDir, 'commondir');
  const commonDir = existsSync(link)
    ? path.resolve(ownDir, (await readFile(link, 'utf8')).trim())
    : ownDir;
  return {
    root: sessionRoot ?? worktreeWorkRoot(topLevel, gitDir, process.env),
    git: { topLevel: topLevel.toString(), gitDir: ownDir, commonDir },
  };
}

/** The checkout's own repository and commit: what a proof has to match. */
export async function currentTarget({
  git: tree,
}: WorktreeIdentity): Promise<ProofTarget | undefined> {
  if (!tree) return undefined;
  const { topLevel } = tree;
  const [head, origin] = await limited(() =>
    Promise.all([
      git(topLevel, ['rev-parse', 'HEAD']),
      git(topLevel, ['config', '--get', 'remote.origin.url']),
    ]),
  );
  const revision = head?.toString().trim();
  if (!revision) return undefined;
  const repo = (origin && repoNameOfRemote(origin.toString())) || path.basename(topLevel);
  return { repo, revision };
}
