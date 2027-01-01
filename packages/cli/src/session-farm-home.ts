// The farm home of the native session this CLI runs in, for a process that lost FARMSLOT_HOME.
// tmux starts panes from the tmux server's environment, so a helper a session launches there keeps
// only the variables passed with `-e`. Without its home the CLI reads ~/.farmslot, whose active
// profile can belong to somebody else.
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { recordedSessionFarmHome } from '@farmslot/agent-runtime/native/session-farm-home';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { readWorkspaceState, resolveWorkspaceRoot } from '@farmslot/slot-config';

import { repoRoot } from './onboarding/repo-root.js';
import { nativeSessionClaimFromEnv } from './native-session-attribution.js';

const entries = (directory: string): string[] =>
  existsSync(directory) ? readdirSync(directory) : [];
const realPath = (path: string): string => (existsSync(path) ? realpathSync(path) : path);

/** The home install.sh saved for this installation, which can lie outside `~/.farmslot*`. */
function savedHome(env: NodeJS.ProcessEnv): string | undefined {
  const root = resolveWorkspaceRoot(env, repoRoot()) ?? currentFarmPaths('node', env).home;
  try {
    return readWorkspaceState<{ schema_version: number; home_dir?: string }>(root)?.home_dir;
  } catch {
    // `farmslot doctor` reports a corrupt state.json; here it only names no further home to search.
    return undefined;
  }
}

/**
 * The homes one farm home's native hosts name for the session. `undefined` in the list is a managed
 * worker whose host recorded none: its home came from its pool, so the journal's place is a guess.
 */
function sessionHomesIn(home: string, sessionId: string): (string | undefined)[] {
  let root: string;
  try {
    root = currentFarmPaths('node', { FARMSLOT_HOME: home }).state.nativeSessions;
  } catch {
    // A home with an unreadable instance marker cannot serve a CLI call, so it is never the answer.
    // The caller still refuses when no other home records the session.
    return [];
  }
  const hosts = [root, ...entries(join(root, 'nodes')).map((node) => join(root, 'nodes', node))];
  return hosts.flatMap((host) => {
    const recorded = recordedSessionFarmHome(join(host, 'sessions'), sessionId);
    if (recorded) return [recorded];
    const workers = join(host, 'workers');
    if (entries(workers).some((owner) => existsSync(join(workers, owner, sessionId))))
      return [undefined];
    return ['sessions', 'archive'].some((kind) =>
      existsSync(join(host, kind, `${sessionId}.journal`)),
    )
      ? [home]
      : [];
  });
}

/** The one home this process's session runs with; undefined without a single answer. */
export function sessionFarmHome(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const sessionId = nativeSessionClaimFromEnv(env)?.sessionId;
  // The id becomes a file name.
  if (!sessionId || !/^[\w-]+$/u.test(sessionId)) return undefined;
  const homes = entries(homedir())
    .filter((name) => name.startsWith('.farmslot'))
    .map((name) => join(homedir(), name));
  const saved = savedHome(env);
  const found = new Map(
    [...homes, ...(saved ? [saved] : [])]
      .flatMap((home) => sessionHomesIn(home, sessionId))
      .map((home) => [home && realPath(home), home]),
  );
  return found.size === 1 ? [...found.values()][0] : undefined;
}

/** Whether this process is in a session and lost its home. */
export function sessionFarmHomeLost(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.FARMSLOT_HOME?.trim() || !nativeSessionClaimFromEnv(env)) return false;
  const home = sessionFarmHome(env);
  return !home || realPath(home) !== realPath(currentFarmPaths('node', env).home);
}

/**
 * Refuses a sign-in the caller did not name when this home is not known to be the session's. An
 * explicit FARMSLOT_HOME is the caller's choice, and a shell outside a session has no claim.
 */
export function assertSessionFarmHome(env: NodeJS.ProcessEnv = process.env): void {
  if (!sessionFarmHomeLost(env)) return;
  throw Object.assign(
    new Error(
      `FARMSLOT_HOME is missing in native session ${nativeSessionClaimFromEnv(env)?.sessionId}, so the sign-in in ${currentFarmPaths('node', env).home} may belong to another principal`,
    ),
    {
      userAction:
        'Pass the session\'s own home, for example: tmux new-session -e FARMSLOT_HOME="$FARMSLOT_HOME" .... To use another sign-in on purpose, name its profile, for example with --gateway <profile>.',
    },
  );
}
