// methods/git-repository.ts — non-git workspace detection, C-locale git exec wrapper, and branch diff parsing
import type {
  BranchDiffStatus,
  GitBranchDiffFile,
  GitBranchDiffResult,
  GitStatusResult,
} from '@farmslot/protocol';

import { withFarmGitArgv } from '../core/farm-git.js';
import { execArgvOnSlot } from '../core/index.js';

export const GIT_C_LOCALE_ENV: Record<string, string> = { LC_ALL: 'C' };

export class GitCommandError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    super(message);
    this.name = 'GitCommandError';
  }
}

/**
 * Only Git's explicit C-locale absence of a repository is treated as non-git.
 * Permission, corruption, and transport/exec failures remain errors.
 */
export function isNotGitRepositoryError(error: unknown): boolean {
  return (
    error instanceof GitCommandError &&
    error.exitCode === 128 &&
    error.stderr.trimStart().startsWith('fatal: not a git repository (or any ')
  );
}

export function nonGitStatusResult(): GitStatusResult {
  return { branch: '', headSha: '', ahead: 0, behind: 0, changes: [], repository: false };
}

export function nonGitBranchDiffResult(base?: string): GitBranchDiffResult {
  return {
    base: base?.trim() || 'main',
    head: '',
    files: [],
    totalAdditions: 0,
    totalDeletions: 0,
  };
}

/**
 * Wrap slot git execution with farm git config and, when requested (e.g. `LC_ALL: 'C'`),
 * apply the locale via `env` in argv so both local and remote node execution observe it.
 */
export const execFarmGitArgvOnSlot: typeof execArgvOnSlot = (vars, argv, options) => {
  const wrapped = withFarmGitArgv(argv);
  const lcAll = options?.env?.LC_ALL;
  return execArgvOnSlot(vars, lcAll ? ['env', `LC_ALL=${lcAll}`, ...wrapped] : wrapped, options);
};

/**
 * Normalize a `--numstat` rename path ("old => new" or "pre/{old => new}/post")
 * to the new path. Git quotes pathological names (tabs, braces) in C-style
 * quoting, which never matches these patterns — such rows pass through raw,
 * matching the pre-rename behavior.
 */
export function numstatNewPath(raw: string): string {
  const braced = raw.match(/^(.*)\{(.*) => (.*)\}(.*)$/);
  if (braced) return `${braced[1]}${braced[3]}${braced[4]}`;
  const plain = raw.match(/^(.*) => (.*)$/);
  if (plain) return plain[2];
  return raw;
}

const VALID_BRANCH_DIFF_STATUSES: BranchDiffStatus[] = ['M', 'A', 'D', 'R'];

function toBranchDiffStatus(char: string): BranchDiffStatus {
  return VALID_BRANCH_DIFF_STATUSES.includes(char as BranchDiffStatus)
    ? (char as BranchDiffStatus)
    : 'M';
}

function parseNumstat(stdout: string): Map<string, { additions: number; deletions: number }> {
  const statMap = new Map<string, { additions: number; deletions: number }>();
  for (const line of stdout.split('\n')) {
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length >= 3) {
      const additions = parseInt(parts[0], 10) || 0;
      const deletions = parseInt(parts[1], 10) || 0;
      statMap.set(numstatNewPath(parts.slice(2).join('\t')), { additions, deletions });
    }
  }
  return statMap;
}

export function parseBranchDiffFiles(input: {
  nameStatusStdout: string;
  numstatStdout: string;
  untrackedStdout: string;
  committedStdout: string;
  worktree: boolean;
}): {
  files: GitBranchDiffFile[];
  totalAdditions: number;
  totalDeletions: number;
} {
  const statMap = parseNumstat(input.numstatStdout);
  const files: GitBranchDiffFile[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const line of input.nameStatusStdout.split('\n')) {
    if (!line) continue;
    const parts = line.split('\t');
    const statusChar = parts[0][0]; // R100 -> R
    if (statusChar === 'R' && parts.length >= 3) {
      const oldPath = parts[1];
      const newPath = parts[2];
      const stats = statMap.get(newPath) ?? { additions: 0, deletions: 0 };
      totalAdditions += stats.additions;
      totalDeletions += stats.deletions;
      files.push({
        path: newPath,
        status: 'R',
        oldPath,
        additions: stats.additions,
        deletions: stats.deletions,
      });
    } else if (parts.length >= 2) {
      const path = parts[1];
      const stats = statMap.get(path) ?? { additions: 0, deletions: 0 };
      totalAdditions += stats.additions;
      totalDeletions += stats.deletions;
      files.push({
        path,
        status: toBranchDiffStatus(statusChar),
        additions: stats.additions,
        deletions: stats.deletions,
      });
    }
  }

  const seen = new Set(files.map((f) => f.path));
  for (const path of input.untrackedStdout.split('\n')) {
    if (!path || seen.has(path)) continue;
    files.push({ path, status: 'A', additions: 0, deletions: 0 });
  }

  if (input.worktree) {
    const committedPaths = new Set<string>();
    for (const line of input.committedStdout.split('\n')) {
      if (!line) continue;
      const parts = line.split('\t');
      if (parts.length >= 2) committedPaths.add(parts[parts.length - 1]);
    }
    for (const file of files) {
      file.committed =
        committedPaths.has(file.path) ||
        (file.oldPath !== undefined && committedPaths.has(file.oldPath));
    }
  }

  return { files, totalAdditions, totalDeletions };
}
