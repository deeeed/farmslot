import type { NativeSessionInfo } from './native-session.js';

/**
 * A native.session.list row. The slash-command catalog and instruction metadata are detail-only:
 * the catalog alone averages ~15 KB a session, so list rows omit both, and read, inspect and
 * subscribe pages carry them for the open session.
 */
export type NativeSessionSummary = Omit<NativeSessionInfo, 'availableCommands' | 'instructions'>;

export function nativeSessionSummary(session: NativeSessionInfo): NativeSessionSummary {
  const {
    availableCommands: _availableCommands,
    instructions: _instructions,
    ...summary
  } = session;
  return summary;
}
