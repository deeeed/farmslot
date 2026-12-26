import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { NativeTurnChanges } from '@farmslot/protocol';

import { NATIVE_CHECKPOINT_WAIT_MS, NativeCheckpoints, withinMs } from '../checkpoint.js';
import type { NativeEventInput } from '../types.js';

import type { ManagerState, SessionRecord } from './types.js';

export function checkpointDirectory(
  state: Pick<ManagerState, 'root'>,
  record: SessionRecord,
): string {
  return join(state.root, 'checkpoints', record.info.id);
}

/**
 * The session's checkpoints, opened once and found again after a host restart (they are kept
 * under the session's refs). A failure to open is not kept: the next use tries again.
 */
export function checkpointsOf(
  state: Pick<ManagerState, 'root'>,
  record: SessionRecord,
): Promise<NativeCheckpoints | undefined> {
  if (!record.checkpoints) {
    const opened = NativeCheckpoints.open(record.info.cwd, record.info.id, {
      indexDir: checkpointDirectory(state, record),
    });
    record.checkpoints = opened;
    opened.catch(() => {
      if (record.checkpoints === opened) record.checkpoints = undefined;
    });
  }
  return record.checkpoints;
}

/** Waits until `deadline` for the last turn's `turn.changes`; later, reports it unavailable. */
export async function finishTurnChanges(record: SessionRecord, deadline: number): Promise<void> {
  const end = record.turnEnd;
  if (!end) return;
  const left = Math.max(0, deadline - Date.now());
  if (
    (await withinMs(
      end.done.then(() => true),
      left,
    )) === undefined
  )
    end.abandon(
      `The checkpoint after this turn took longer than ${NATIVE_CHECKPOINT_WAIT_MS / 1000} s`,
    );
}

/**
 * The checkpoint a turn starts from, before the runner write. Delivery waits for it until
 * `deadline`; slower, the turn reports its changes unavailable and the late result is unused.
 */
export async function checkpointBefore(
  state: Pick<ManagerState, 'root'>,
  record: SessionRecord,
  commandId: string,
  deadline: number,
): Promise<void> {
  record.turnStart = undefined;
  // A read-only checkout is never written, so its turns change nothing to checkpoint.
  if (record.readOnlyCheckout) return;
  const late = {
    commandId,
    unavailable: `The checkpoint before this turn took longer than ${NATIVE_CHECKPOINT_WAIT_MS / 1000} s`,
  };
  // The previous turn's checkpoint used the whole wait: none is started that would go unused.
  if (Date.now() >= deadline) {
    if (record.checkpoints) record.turnStart = late;
    return;
  }
  // `null`: the working directory is not in a Git working tree, so its turns report nothing.
  const taken = (async () => {
    const checkpoints = await checkpointsOf(state, record);
    return checkpoints ? { from: await checkpoints.take() } : null;
  })().catch((error: unknown) => ({
    unavailable: `The checkpoint before this turn failed: ${(error as Error).message}`,
  }));
  const start = await withinMs(taken, Math.max(0, deadline - Date.now()));
  if (start === undefined) record.turnStart = late;
  else if (start) record.turnStart = { commandId, ...start };
}

/** The turn's checkpoint after it, and `turn.changes` between the two, once. */
export function checkpointAfter(
  state: Pick<ManagerState, 'sessions'>,
  record: SessionRecord,
  start: NonNullable<SessionRecord['turnStart']>,
  appendEvent: (record: SessionRecord, event: NativeEventInput) => void,
): void {
  let reported = false;
  const report = (changes: NativeTurnChanges) => {
    if (reported || state.sessions.get(record.info.id) !== record) return;
    reported = true;
    if (record.turnEnd === end) record.turnEnd = undefined;
    appendEvent(record, { type: 'turn.changes', commandId: start.commandId, changes });
  };
  const end: NonNullable<SessionRecord['turnEnd']> = {
    done: Promise.resolve(),
    abandon: (reason) => report({ files: [], unavailable: reason }),
  };
  record.turnEnd = end;
  end.done = (async () => {
    try {
      const checkpoints = start.from && (await record.checkpoints);
      report(
        start.from && checkpoints
          ? await checkpoints.changes(start.from, await checkpoints.take())
          : { files: [], unavailable: start.unavailable ?? 'No checkpoint before this turn' },
      );
    } catch (error) {
      report({
        files: [],
        unavailable: `The checkpoint after this turn failed: ${(error as Error).message}`,
      });
    }
  })();
}

/** Deletes the session's checkpoints; a failure is shown and the next close tries again. */
export async function dropCheckpoints(
  state: Pick<ManagerState, 'root'>,
  record: SessionRecord,
  appendEvent: (record: SessionRecord, event: NativeEventInput) => void,
): Promise<void> {
  // A session that never took one (outside Git, read-only, no turn) has no index directory.
  if (!record.checkpoints && !existsSync(checkpointDirectory(state, record))) return;
  try {
    await (await checkpointsOf(state, record))?.remove();
  } catch (error) {
    appendEvent(record, {
      type: 'error',
      text: `This session's checkpoints were not deleted: ${(error as Error).message}. Close it again to retry.`,
    });
  }
}

/** Files the note names; the agent finds the rest with Git. */
const NOTE_FILES_LIMIT = 20;

/** Keeps what the agent's next turn is told, across restores and host restarts. */
export function noteRestoredFiles(record: SessionRecord, changes: NativeTurnChanges): void {
  const earlier: string[] = JSON.parse(record.context.filesRestored ?? '[]');
  const files = new Set([...earlier, ...changes.files.map((file) => file.path)]);
  record.context.filesRestored = JSON.stringify([...files]);
}

/** Tells the agent that files changed under it, ahead of the first message after a restore. */
export function restoredFilesNote(record: SessionRecord): string | undefined {
  if (!record.context.filesRestored) return undefined;
  const files: string[] = JSON.parse(record.context.filesRestored);
  const more = files.length - NOTE_FILES_LIMIT;
  const names = files.slice(0, NOTE_FILES_LIMIT).map((file) => JSON.stringify(file));
  return `[Farmslot] Since your last turn the user restored files in this working tree to an earlier checkpoint. HEAD, the index and branches did not move. Read these files again before you rely on them or edit them: ${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}.\n\n`;
}
