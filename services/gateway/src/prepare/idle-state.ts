import { shellQuote } from '../core/tmux.js';

/** Separates the idle-state report from the output of the command it follows (a fetch). */
export const IDLE_STATE_MARKER = '__FARMSLOT_IDLE_STATE__';

/** What the idle reset reads from the slot repo, in the same call as its fetch. */
export interface SlotIdleState {
  /** The checkout's .git is a file: a linked worktree. */
  linked: boolean;
  /** `git rev-parse --abbrev-ref HEAD`: a branch name, or HEAD when detached. */
  branch: string;
  head: string;
  /** origin/<default>, empty when the slot has never fetched it. */
  base: string;
  originHead: string;
  /**
   * Tracked or untracked changes, an index lock, flagged index entries, a merge in progress, or
   * a status or index read that failed.
   */
  dirty: boolean;
}

/**
 * One shell command, run in the slot repo, that prints SlotIdleState after the marker. It
 * takes no lock and writes nothing (`--no-optional-locks`), so it is safe before any guard.
 */
export function idleStateCommand(defaultBranch: string): string {
  const baseRef = shellQuote(`refs/remotes/origin/${defaultBranch}`);
  const pending = [
    'index.lock',
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-merge',
    'rebase-apply',
  ]
    .map((name) => `[ -e "$(git rev-parse --git-path ${name})" ]`)
    .join(' || ');
  return [
    `printf '%s\\n' ${IDLE_STATE_MARKER}`,
    `if [ -f .git ]; then echo linked=1; else echo linked=0; fi`,
    `echo "branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null)"`,
    `echo "head=$(git rev-parse --verify --quiet HEAD)"`,
    `echo "base=$(git rev-parse --verify --quiet ${baseRef})"`,
    `echo "originHead=$(git symbolic-ref --quiet refs/remotes/origin/HEAD)"`,
    // Clean only when status and the index read succeed and show nothing: untracked files count
    // whatever status.showUntrackedFiles says, flags hide edits from status, and a pending
    // merge or rebase is not an idle checkout.
    `if changes=$(git --no-optional-locks status --porcelain --untracked-files=normal) && [ -z "$changes" ] && entries=$(git ls-files -v) && ! printf '%s\\n' "$entries" | grep -q '^[hsmrckS] ' && ! { ${pending}; }; then echo dirty=0; else echo dirty=1; fi`,
  ].join('; ');
}

/** The report after the marker; null when the command did not reach it. */
export function parseIdleState(stdout: string): SlotIdleState | null {
  const at = stdout.lastIndexOf(IDLE_STATE_MARKER);
  if (at < 0) return null;
  const fields = new Map<string, string>();
  for (const line of stdout.slice(at + IDLE_STATE_MARKER.length).split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) fields.set(line.slice(0, eq), line.slice(eq + 1).trim());
  }
  return {
    linked: fields.get('linked') === '1',
    branch: fields.get('branch') ?? '',
    head: fields.get('head') ?? '',
    base: fields.get('base') ?? '',
    originHead: fields.get('originHead') ?? '',
    dirty: fields.get('dirty') !== '0',
  };
}

/**
 * The reset would change nothing: HEAD is the target branch at origin/<default>, origin/HEAD
 * names it, and the checkout is clean. Such a slot needs no parking and no destructive reset.
 */
export function alreadyIdle(state: SlotIdleState, target: string, defaultBranch: string): boolean {
  return (
    !state.dirty &&
    state.branch === target &&
    state.head !== '' &&
    state.head === state.base &&
    state.originHead === `refs/remotes/origin/${defaultBranch}`
  );
}
