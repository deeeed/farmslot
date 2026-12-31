import type { Methods } from '@farmslot/protocol';

/**
 * Commands, live subagent tails, queued file bytes, chapter titles and the session watch list (gateway read
 * exceptions) a native view sends; other reads use the resource cache.
 */
export type NativeSessionCommand =
  | typeof Methods.NATIVE_SESSION_CREATE
  | typeof Methods.NATIVE_SESSION_ENSURE
  | typeof Methods.NATIVE_SESSION_SET_APPROVAL_MODE
  | typeof Methods.NATIVE_SESSION_SWITCH_PROFILE
  | typeof Methods.NATIVE_SESSION_WATCH_CREATE
  | typeof Methods.NATIVE_SESSION_SET_MODEL
  | typeof Methods.NATIVE_SESSION_RESTORE_FILES
  | typeof Methods.NATIVE_SESSION_RENAME
  | typeof Methods.NATIVE_SESSION_ATTACHMENT_READ
  | typeof Methods.NATIVE_SESSION_ATTACHMENT_UPLOAD
  | typeof Methods.NATIVE_SESSION_SEND
  | typeof Methods.NATIVE_SESSION_RESPOND
  | typeof Methods.NATIVE_SESSION_INTERRUPT
  | typeof Methods.NATIVE_SESSION_CANCEL
  | typeof Methods.NATIVE_SESSION_EDIT_QUEUED
  | typeof Methods.NATIVE_SESSION_STEER_ALL_QUEUED
  | typeof Methods.NATIVE_SESSION_TURN_DIFF
  | typeof Methods.NATIVE_SESSION_SUBAGENT_READ
  | typeof Methods.NATIVE_SESSION_WORK_READ
  | typeof Methods.NATIVE_SESSION_WORKSPACE_RESOLVE
  | typeof Methods.NATIVE_SESSION_CLOSE
  | typeof Methods.NATIVE_SESSION_OUTLINE_GET
  | typeof Methods.NATIVE_SESSION_OUTLINE_UPDATE
  | typeof Methods.NATIVE_SESSION_CARD_RECEIPTS_GET
  | typeof Methods.NATIVE_SESSION_CARD_RECEIPTS_UPDATE
  | typeof Methods.NATIVE_SESSION_WATCH_LIST
  | typeof Methods.NATIVE_SESSION_WATCH_CANCEL
  | typeof Methods.NATIVE_PROFILE_ADD
  | typeof Methods.NATIVE_PROFILE_REMOVE
  | typeof Methods.SLOT_RELEASE_MANUAL;

export interface NativeSessionApi {
  request<T = unknown>(
    method: NativeSessionCommand,
    params?: unknown,
    options?: { timeout?: number | null },
  ): Promise<T>;
}
