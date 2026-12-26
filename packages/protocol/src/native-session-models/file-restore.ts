import type {
  NativeSessionCatalogResult,
  NativeSessionEvent,
  NativeSessionInfo,
} from '../rpc/native-session.js';

/** The restore a client offers on a `turn.changes` or `files.restored` event. */
export interface NativeFileRestoreAction {
  sequence: number;
  label: string;
  /** What to ask first: later changes, by hand too, are undone with it. */
  confirm: string;
}

const KEPT = 'Commits, branches and the conversation stay as they are, and you can undo this.';

/** Undefined where nothing can be restored, and on a gateway without file restore. */
export function nativeFileRestoreAction(
  event: Pick<NativeSessionEvent, 'type' | 'sequence' | 'changes' | 'data'>,
  session: Pick<NativeSessionInfo, 'workerManaged' | 'state' | 'resumesOnInput'> | undefined,
  catalog: Pick<NativeSessionCatalogResult, 'fileRestore'> | undefined,
): NativeFileRestoreAction | undefined {
  if (!catalog?.fileRestore || !session || session.workerManaged) return undefined;
  // Closing deletes the checkpoints, unless only the host stopped.
  if (session.state === 'closed' && !session.resumesOnInput) return undefined;
  if (!event.changes?.from || !event.changes.files.length) return undefined;
  const { sequence } = event;
  if (event.type === 'turn.changes')
    return {
      sequence,
      label: 'Restore files',
      confirm: `Put the files back as they were before this turn? Every later change is undone too, including edits made by hand. ${KEPT}`,
    };
  if (event.type === 'files.restored')
    return {
      sequence,
      label: event.data?.undo ? 'Restore again' : 'Undo restore',
      confirm: `Put the files back as they were before this restore? Changes made since are undone too. ${KEPT}`,
    };
  return undefined;
}
