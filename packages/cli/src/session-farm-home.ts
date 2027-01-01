// The farm home of the native session this CLI runs in, for a process that lost FARMSLOT_HOME.
// tmux starts panes from the tmux server's environment, so a helper a session launches there keeps
// only the variables passed with `-e`. Without its home the CLI reads ~/.farmslot, whose active
// profile can belong to somebody else.
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { nativeSessionClaimFromEnv } from './native-session-attribution.js';

const entries = (directory: string): string[] =>
  existsSync(directory) ? readdirSync(directory) : [];

/** Whether this home's native host keeps the session: its own chats, or a node's, or a worker's. */
function recordsSession(home: string, sessionId: string): boolean {
  let root: string;
  try {
    root = currentFarmPaths('node', { FARMSLOT_HOME: home }).state.nativeSessions;
  } catch {
    // A home with an unreadable instance marker cannot serve a CLI call, so it is never the answer.
    // The caller still refuses when no other home records the session.
    return false;
  }
  const hosts = [root, ...entries(join(root, 'nodes')).map((node) => join(root, 'nodes', node))];
  return hosts.some(
    (host) =>
      ['sessions', 'archive'].some((kind) =>
        existsSync(join(host, kind, `${sessionId}.journal`)),
      ) ||
      entries(join(host, 'workers')).some((owner) =>
        existsSync(join(host, 'workers', owner, sessionId)),
      ),
  );
}

/** The one `~/.farmslot*` home that records this process's session; undefined when none or several do. */
export function sessionFarmHome(
  env: NodeJS.ProcessEnv = process.env,
  userHome = homedir(),
): string | undefined {
  const sessionId = nativeSessionClaimFromEnv(env)?.sessionId;
  // The id becomes a file name.
  if (!sessionId || !/^[\w-]+$/u.test(sessionId)) return undefined;
  const homes = new Map(
    entries(userHome)
      .filter((name) => name.startsWith('.farmslot'))
      .map((name) => join(userHome, name))
      .filter((home) => recordsSession(home, sessionId))
      .map((home) => [realpathSync(home), home]),
  );
  return homes.size === 1 ? [...homes.values()][0] : undefined;
}

/**
 * Refuses a stored credential from a home that is not known to be the session's. An explicit
 * FARMSLOT_HOME is the caller's choice, and a shell outside a session has no claim to check.
 */
export function assertSessionFarmHome(env: NodeJS.ProcessEnv = process.env): void {
  const sessionId = nativeSessionClaimFromEnv(env)?.sessionId;
  if (env.FARMSLOT_HOME?.trim() || !sessionId) return;
  const recorded = sessionFarmHome(env);
  const { home } = currentFarmPaths('node', env);
  if (recorded && existsSync(home) && realpathSync(home) === realpathSync(recorded)) return;
  throw Object.assign(
    new Error(
      `FARMSLOT_HOME is missing in native session ${sessionId}, so the sign-in in ${home} may belong to another principal`,
    ),
    {
      userAction: `Pass the session's own home, for example: tmux new-session -e FARMSLOT_HOME="$FARMSLOT_HOME" ...${recorded ? ` (this session's home is ${recorded})` : ''}. To use another sign-in on purpose, name it with --gateway <profile>.`,
    },
  );
}
