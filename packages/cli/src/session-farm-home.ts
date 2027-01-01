// The farm home of the native session this CLI runs in, for a process that lost FARMSLOT_HOME.
// tmux starts panes from the tmux server's environment, so a helper a session launches there keeps
// only the variables passed with `-e`. Without its home the CLI reads ~/.farmslot, whose active
// profile can belong to somebody else.
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { recordedSessionFarmHome } from '@farmslot/agent-runtime/native/session-farm-home';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { nativeSessionClaimFromEnv } from './native-session-attribution.js';

/**
 * `known`: the one home the session runs with. `worker`: a managed worker of a host that did not
 * record homes yet; its home came from its pool, so the journal's place would be a guess.
 */
type SessionHome = { kind: 'known'; home: string } | { kind: 'worker' } | { kind: 'unknown' };

const entries = (directory: string): string[] =>
  existsSync(directory) ? readdirSync(directory) : [];
const realPath = (path: string): string => (existsSync(path) ? realpathSync(path) : path);

/** What one farm home's native hosts say about the session. */
function findSession(home: string, sessionId: string): SessionHome {
  let root: string;
  try {
    root = currentFarmPaths('node', { FARMSLOT_HOME: home }).state.nativeSessions;
  } catch {
    // A home with an unreadable instance marker cannot serve a CLI call, so it is never the answer.
    // The caller still refuses when no other home records the session.
    return { kind: 'unknown' };
  }
  for (const host of [root, ...entries(join(root, 'nodes')).map((n) => join(root, 'nodes', n))]) {
    const recorded = recordedSessionFarmHome(join(host, 'sessions'), sessionId);
    if (recorded) return { kind: 'known', home: recorded };
    const workers = join(host, 'workers');
    if (entries(workers).some((owner) => existsSync(join(workers, owner, sessionId))))
      return { kind: 'worker' };
    if (
      ['sessions', 'archive'].some((kind) => existsSync(join(host, kind, `${sessionId}.journal`)))
    )
      return { kind: 'known', home };
  }
  return { kind: 'unknown' };
}

function lookUp(env: NodeJS.ProcessEnv, otherHome?: string): SessionHome {
  const sessionId = nativeSessionClaimFromEnv(env)?.sessionId;
  // The id becomes a file name.
  if (!sessionId || !/^[\w-]+$/u.test(sessionId)) return { kind: 'unknown' };
  const homes = entries(homedir())
    .filter((name) => name.startsWith('.farmslot'))
    .map((name) => join(homedir(), name));
  const found = [...homes, ...(otherHome ? [otherHome] : [])]
    .map((home) => findSession(home, sessionId))
    .filter((answer) => answer.kind !== 'unknown');
  const distinct = new Map(
    found.map((answer) => [answer.kind === 'known' ? realPath(answer.home) : '', answer]),
  );
  return distinct.size === 1 ? [...distinct.values()][0]! : { kind: 'unknown' };
}

/** The home this process's session runs with; `otherHome` is searched beside `~/.farmslot*`. */
export function sessionFarmHome(
  env: NodeJS.ProcessEnv = process.env,
  otherHome?: string,
): string | undefined {
  const answer = lookUp(env, otherHome);
  return answer.kind === 'known' ? answer.home : undefined;
}

/** Whether this process is in a session, lost its home, and no record says which one it was. */
export function sessionFarmHomeLost(
  env: NodeJS.ProcessEnv = process.env,
  otherHome?: string,
): boolean {
  if (env.FARMSLOT_HOME?.trim() || !nativeSessionClaimFromEnv(env)) return false;
  const answer = lookUp(env, otherHome);
  if (answer.kind === 'worker') return false;
  const { home } = currentFarmPaths('node', env);
  return answer.kind === 'unknown' || realPath(answer.home) !== realPath(home);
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
