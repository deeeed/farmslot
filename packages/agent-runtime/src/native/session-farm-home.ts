// The farm home each session was started with, beside its journal. A managed worker's home comes
// from its pool and can differ from the home that keeps the journal, so the journal's place alone
// does not say whose CLI sign-in the session uses. The CLI reads this when a process it runs in
// kept its session id but lost FARMSLOT_HOME, as in a tmux pane.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { durableWrite, privateDirectory } from './storage.js';

const recordFile = (sessions: string, sessionId: string) =>
  join(sessions, 'farm-homes', `${sessionId}.json`);

/**
 * `environment` is the one the session's runner gets. Without FARMSLOT_HOME its CLI uses the default
 * home under its own HOME, which a named profile can set apart from this host's. A relative home is
 * relative to `cwd`, where the runner starts: a tmux pane can open anywhere else.
 */
export function recordSessionFarmHome(
  sessions: string,
  sessionId: string,
  environment: NodeJS.ProcessEnv,
  cwd: string,
): void {
  const userHome = environment.HOME?.trim() || homedir();
  const configured = environment.FARMSLOT_HOME?.trim() || '~/.farmslot';
  privateDirectory(join(sessions, 'farm-homes'));
  durableWrite(recordFile(sessions, sessionId), {
    home: resolve(
      cwd,
      configured.replace(/^~(?=\/|$)/u, () => userHome),
    ),
  });
}

/** Undefined for a session whose host predates this record. */
export function recordedSessionFarmHome(sessions: string, sessionId: string): string | undefined {
  const file = recordFile(sessions, sessionId);
  if (!existsSync(file)) return undefined;
  const record: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (
    typeof record === 'object' &&
    record !== null &&
    'home' in record &&
    typeof record.home === 'string' &&
    record.home
  )
    return record.home;
  throw new Error(`${file} names no farm home`);
}
