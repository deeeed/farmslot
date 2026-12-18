// onboarding/clone-progress.ts - git clone progress flag and status announcement helper.
export type CloneStdio = 'inherit' | [number, number, number];

export interface GitCloneTarget {
  /** Arguments placed after `git clone --progress|--quiet`. */
  targetArgs: readonly string[];
  /** Human-readable status line emitted before `git clone` when `stdio === 'inherit'`. */
  statusLine: string;
}

export interface GitClonePlan {
  /** Full argv passed to `git` (`['clone', '--progress' | '--quiet', ...targetArgs]`). */
  args: string[];
  /** Pre-clone status line for human (`stdio === 'inherit'`) runs; omitted in quiet/JSON mode. */
  statusLine?: string;
}

/**
 * Build `git clone` arguments and an optional pre-clone status announcement.
 * Human runs (`stdio === 'inherit'`) always announce the clone up front; `--progress` is only
 * passed when stderr is a real TTY (`isTty`) so piped runners do not receive multi-KB `\r` bursts
 * on stderr. Non-inherit (`--json` / silent) runs keep `--quiet` with no status line.
 */
export function buildGitClonePlan(
  stdio: CloneStdio,
  target: GitCloneTarget,
  isTty: boolean = Boolean(process.stderr.isTTY),
): GitClonePlan {
  if (stdio === 'inherit') {
    const progressFlag = isTty ? '--progress' : '--quiet';
    return { args: ['clone', progressFlag, ...target.targetArgs], statusLine: target.statusLine };
  }
  return { args: ['clone', '--quiet', ...target.targetArgs] };
}

export function packCloneTarget(source: string, dest: string): GitCloneTarget {
  // Omit the raw remote URL from status output so embedded HTTPS credentials never leak into logs.
  return { targetArgs: [source, dest], statusLine: `cloning pack into ${dest}` };
}

export function slotCloneTarget(url: string, repoPath: string, reference?: string): GitCloneTarget {
  return reference
    ? {
        targetArgs: ['--reference-if-able', reference, '--dissociate', url, repoPath],
        statusLine: `cloning repo into ${repoPath} (reference ${reference})`,
      }
    : {
        targetArgs: ['--filter=blob:none', url, repoPath],
        statusLine: `cloning repo into ${repoPath} (blobless)`,
      };
}

export function runGitClone(
  stdio: CloneStdio,
  target: GitCloneTarget,
  cwd: string,
  exec: (cmd: string, args: string[], opts: { cwd: string; stdio: CloneStdio }) => void,
  info?: (msg: string) => void,
  isTty: boolean = Boolean(process.stderr.isTTY),
): void {
  const plan = buildGitClonePlan(stdio, target, isTty);
  if (plan.statusLine) info?.(plan.statusLine);
  exec('git', plan.args, { cwd, stdio });
}
