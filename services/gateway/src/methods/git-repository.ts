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

// Upstream `git diff` against the working tree refreshes stat metadata via
// .git/index.lock even when --no-optional-locks is set. Copy the index to a
// private temp file so read-only diffs never contend with prepare checkouts.
const READONLY_GIT_DIFF_INDEX_SCRIPT = [
  'tmp=""',
  'cleanup() { [ -n "$tmp" ] && rm -f "$tmp" "$tmp.lock"; }',
  'trap cleanup EXIT',
  'idx=$(git --no-optional-locks rev-parse --git-path index 2>/dev/null || true)',
  'if [ -n "$idx" ] && [ -f "$idx" ]; then',
  '  tmp=$(mktemp "${TMPDIR:-/tmp}/farmslot-git-index.XXXXXX" 2>/dev/null || true)',
  '  if [ -n "$tmp" ] && cp "$idx" "$tmp" 2>/dev/null; then',
  '    export GIT_INDEX_FILE="$tmp"',
  '  fi',
  'fi',
  'status=0',
  '"$@" || status=$?',
  'exit "$status"',
].join('\n');

const GIT_FLAGS_WITH_VALUE = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
]);

function isWorkingTreeGitDiffArgv(argv: readonly string[]): boolean {
  if (argv[0] !== 'git' || !argv.includes('--no-optional-locks')) return false;
  let i = 1;
  while (i < argv.length && argv[i].startsWith('-')) {
    const flag = argv[i];
    if (flag === '--') break;
    i += GIT_FLAGS_WITH_VALUE.has(flag) ? 2 : 1;
  }
  if (argv[i] !== 'diff') return false;
  for (let j = i + 1; j < argv.length; j++) {
    const arg = argv[j];
    if (arg === '--') break;
    if (arg === '--cached' || arg === '--staged' || arg === '--no-index' || arg.includes('..')) {
      return false;
    }
  }
  return true;
}

/**
 * Wrap slot git argv with farm git config, optional `LC_ALL`, and temporary
 * index isolation for working-tree `git diff` reads marked `--no-optional-locks`.
 */
export function farmGitArgv(argv: string[], env?: Record<string, string>): string[] {
  const wrapped = withFarmGitArgv(argv);
  const withLocale = env?.LC_ALL ? ['env', `LC_ALL=${env.LC_ALL}`, ...wrapped] : wrapped;
  return isWorkingTreeGitDiffArgv(argv)
    ? ['bash', '-c', READONLY_GIT_DIFF_INDEX_SCRIPT, 'git-diff-readonly', ...withLocale]
    : withLocale;
}

/**
 * Wrap slot git execution with farm git config and, when requested (e.g. `LC_ALL: 'C'`),
 * apply the locale via `env` in argv so both local and remote node execution observe it.
 */
export const execFarmGitArgvOnSlot: typeof execArgvOnSlot = (vars, argv, options) =>
  execArgvOnSlot(vars, farmGitArgv(argv, options?.env), options);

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
