// The farm home each session was started with, beside its journal. A managed worker's home comes
// from its pool and can differ from the home that keeps the journal, so the journal's place alone
// does not say whose CLI sign-in the session uses. The CLI reads this when a process it runs in
// kept its session id but lost FARMSLOT_HOME, as in a tmux pane.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { durableWrite, privateDirectory } from './storage.js';

const recordFile = (sessions: string, sessionId: string) =>
  join(sessions, 'farm-homes', `${sessionId}.json`);

/** `environment` is the one the session's runner gets; without FARMSLOT_HOME it uses the default. */
export function recordSessionFarmHome(
  sessions: string,
  sessionId: string,
  environment: NodeJS.ProcessEnv,
): void {
  privateDirectory(join(sessions, 'farm-homes'));
  durableWrite(recordFile(sessions, sessionId), {
    home: currentFarmPaths('node', { FARMSLOT_HOME: environment.FARMSLOT_HOME }).home,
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
