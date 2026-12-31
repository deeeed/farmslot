// What a session that its host stopped under tells the user to do next.
import type { NativeSessionInfo } from '@farmslot/protocol';

export const STOPPED_RECOVERY =
  'Native host stopped. Verify the old process group is stopped, then explicitly resume the saved native identity.';
const RESUMABLE_STOPPED_RECOVERY =
  'Native host stopped mid-turn. The old process is confirmed stopped. Send a message to resume the saved session in place.';
/** The event and error text: its process may only be confirmed stopped later, so it claims neither. */
export const STOPPED_MID_TURN = 'Native host stopped mid-turn.';

/**
 * Keep the strict copy only where it holds. A session that a message resumes, with its process
 * confirmed stopped, has nothing left to verify; journals of older hosts say so in both fields.
 */
export function updateStoppedRecovery(info: NativeSessionInfo): void {
  if (info.resumesOnInput && info.processStopped) {
    if (info.recovery === STOPPED_RECOVERY) info.recovery = RESUMABLE_STOPPED_RECOVERY;
    if (info.error === STOPPED_RECOVERY) info.error = STOPPED_MID_TURN;
  } else if (info.recovery === RESUMABLE_STOPPED_RECOVERY) info.recovery = STOPPED_RECOVERY;
}
