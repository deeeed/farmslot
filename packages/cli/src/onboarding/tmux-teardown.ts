// tmux-teardown.ts: exact-name tmux session teardown for `farmslot uninstall`.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';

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
  '#{session_name}\t#{@farmslot-review-workspace}\t#{session_path}';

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

/** Review worker sessions this install owns, from a `tmux list-sessions -F REVIEW_SESSION_FORMAT`
 *  listing: the session must carry the `@farmslot-review-workspace` tag the review launcher sets
 *  AND run from inside one of `roots` (review workspaces live under the farmslot home). An
 *  untagged session, or another install's review session, is never selected. */
export function ownedReviewSessions(listing: string, roots: string[]): string[] {
  const owned: string[] = [];
  for (const line of listing.split('\n')) {
    const [name, tag, path] = line.split('\t');
    if (!name || !tag || !path) continue;
    if (roots.some((root) => isInside(path, root))) owned.push(name);
  }
  return owned;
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
