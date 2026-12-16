// tmux-teardown.ts: exact-name tmux session teardown for `farmslot uninstall`.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

/** Best-effort: kill a slot's tmux session. Scoped to one session id, never kill-server,
 *  which would take down other installs' sessions on the shared default tmux server. The `=`
 *  prefix forces an exact-name match: without it, tmux falls back to prefix matching when no
 *  exact session exists, so a dead session `mm` in this workspace's pool would kill an
 *  unrelated live `mm-1`/`mmprod-1` on the same server, exactly the cross-install kill this
 *  teardown exists to avoid. Any failure (tmux missing, session already gone) is silently
 *  ignored; a killed session is reported so the operator can see what was torn down. */
export function killTmuxSession(session: string, hooks: TeardownHooks): void {
  const result = spawnSync('tmux', ['kill-session', '-t', `=${session}`], { encoding: 'utf-8' });
  if (result.status === 0) hooks.step(`stopped tmux session ${session}`);
}

export interface TeardownHooks {
  step: (label: string) => void;
}

export const REVIEW_SESSION_FORMAT =
  '#{session_name}\t#{@farmslot-review-workspace}\t#{session_path}\t#{@farmslot-review-run}';

function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isInside(child: string, dir: string): boolean {
  const c = realOrResolved(child);
  const d = realOrResolved(dir);
  return c === d || c.startsWith(d + sep);
}

/** The review workspace dir (`.../runs/<workspaceId>`) a session runs in, when `tag` names it. */
function reviewWorkspaceDir(sessionPath: string, tag: string): string | null {
  for (let dir = realOrResolved(sessionPath); dir !== dirname(dir); dir = dirname(dir)) {
    if (basename(dir) === tag && basename(dirname(dir)) === 'runs') return dir;
  }
  return null;
}

/** True when the review launch record in `<workspace>/task/.terminal-launch.json` names this
 *  session and workspace id, i.e. the session is the one the review launcher started there. */
function launchRecordMatches(workspaceDir: string, tag: string, session: string): boolean {
  try {
    const record = JSON.parse(
      readFileSync(join(workspaceDir, 'task', '.terminal-launch.json'), 'utf-8'),
    ) as { workspaceId?: unknown; session?: unknown };
    return record.workspaceId === tag && record.session === session;
  } catch {
    // A missing or unreadable record is expected (other producers, interrupted launches): skip.
    return false;
  }
}

const SAFE_ID = /^[A-Za-z0-9._-]+$/;

/** `attemptId` of the review task handoff in `taskDir`, or null when it cannot be read. */
function handoffAttempt(taskDir: string): string | null {
  try {
    const file = join(taskDir, 'inputs', 'handoff.json');
    const handoff = JSON.parse(readFileSync(file, 'utf-8')) as { attemptId?: unknown };
    return typeof handoff.attemptId === 'string' ? handoff.attemptId : null;
  } catch {
    return null; // no task written yet, or not a review task dir: unverifiable, skip
  }
}

/** True when `<workspace>/identity.json` (written at allocation, before any task handoff) names
 *  this workspace and run. */
function allocationIdentityMatches(dir: string, tag: string, run: string): boolean {
  try {
    return sameIds(JSON.parse(readFileSync(join(dir, 'identity.json'), 'utf-8')) as Ids, tag, run);
  } catch {
    return false; // no allocation identity yet, or unreadable: unverifiable, skip
  }
}

type Ids = { workspaceId?: unknown; runId?: unknown };
const sameIds = (ids: Ids, tag: string, run: string): boolean =>
  ids.workspaceId === tag && ids.runId === run;

/** `<workspace>/transfer.json` (a continuation's handover). Only a missing file reads as
 *  'missing'; anything unreadable or malformed is 'invalid' and verifies neither round. */
function readTransferState(dir: string): 'missing' | 'invalid' | Ids {
  let text: string;
  try {
    text = readFileSync(join(dir, 'transfer.json'), 'utf-8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid';
  }
  try {
    const to = (JSON.parse(text) as { to?: Ids }).to;
    return to && typeof to === 'object' ? to : 'invalid';
  } catch {
    return 'invalid'; // corrupt receipt: matches no round
  }
}

/** The gateway's worktree shell (workspace-terminal.ts): `review-shell-<id>` (round 1, task in
 *  `task/`) or `review-shell-<id>-<sha256(run)[0:12]>` (continuation, task in `tasks/<run>/`).
 *  Verified by that task's handoff `attemptId`, or before the handoff exists by the allocation
 *  identity plus the transfer receipt (none for round 1, one handing over to this run). */
function worktreeShellMatches(dir: string, tag: string, session: string, run?: string): boolean {
  if (!run || !SAFE_ID.test(run)) return false;
  if (session === `review-shell-${tag}`)
    return (
      handoffAttempt(join(dir, 'task')) === run ||
      (allocationIdentityMatches(dir, tag, run) && readTransferState(dir) === 'missing')
    );
  const runTag = createHash('sha256').update(run).digest('hex').slice(0, 12);
  if (session !== `review-shell-${tag}-${runTag}`) return false;
  if (handoffAttempt(join(dir, 'tasks', run)) === run) return true;
  const transfer = readTransferState(dir);
  const handedOver = typeof transfer === 'object' && sameIds(transfer, tag, run);
  return handedOver && allocationIdentityMatches(dir, tag, run);
}

/** Sessions this install owns, from a `tmux list-sessions -F REVIEW_SESSION_FORMAT` listing: a
 *  plain-id tag, running in `<root>/.../runs/<tag>` under an owned root, and verified as that
 *  workspace's review worker or worktree shell. Anything unverifiable is left running. */
export function ownedReviewSessions(listing: string, roots: string[]): string[] {
  const owned: string[] = [];
  for (const line of listing.split('\n')) {
    const [name, tag, path, run] = line.split('\t');
    if (!name || !tag || !path || !SAFE_ID.test(tag)) continue;
    const workspace = reviewWorkspaceDir(path, tag);
    if (!workspace || !roots.some((root) => isInside(workspace, root))) continue;
    const verified = launchRecordMatches(workspace, tag, name);
    if (verified || worktreeShellMatches(workspace, tag, name, run)) owned.push(name);
  }
  return owned;
}

/** Roots whose review sessions an uninstall may stop. Review workspaces live in the home, so the
 *  home counts only when state.json recorded it (not the --force fallback to the ambient home)
 *  and it is not kept for another gateway (--keep-home). */
export function reviewTeardownRoots(plan: {
  workspaceRoot: string;
  homeDir: string;
  homeRecorded: boolean;
  home: string;
}): string[] {
  const ownsHome = plan.homeRecorded && plan.home !== 'keep';
  return [plan.workspaceRoot, ...(ownsHome ? [plan.homeDir] : [])];
}

/** Stop this install's review worker sessions: they outlive the stopped gateway and keep a model
 *  session running inside the home being removed. Best-effort exact-name kills; never throws. */
export function teardownReviewSessions(roots: string[], hooks: TeardownHooks): void {
  const result = spawnSync('tmux', ['list-sessions', '-F', REVIEW_SESSION_FORMAT], {
    encoding: 'utf-8',
  });
  if (result.status !== 0) return; // tmux missing or no server: nothing to stop
  for (const session of ownedReviewSessions(result.stdout, roots)) {
    killTmuxSession(session, hooks);
  }
}
