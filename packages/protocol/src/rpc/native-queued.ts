import type { NativeCommandReceipt, NativeCommandState } from './native-command-receipt.js';
import type { NativeSessionTargetParams } from './native-session.js';

/** Maximum UTF-8 byte length accepted when editing a queued follow-up in place. */
export const NATIVE_QUEUED_EDIT_MAX_BYTES = 256 * 1024;

/** Updates an actively queued follow-up prompt in place while preserving FIFO order and attachments. */
export interface NativeSessionEditQueuedParams extends NativeSessionTargetParams {
  commandId: string;
  text: string;
}

export interface NativeSessionEditQueuedResult {
  receipt: NativeCommandReceipt;
}

/** Coalesces active queued follow-ups in FIFO order and delivers them as one combined steer turn. */
export interface NativeSessionSteerAllQueuedParams extends NativeSessionTargetParams {
  /** Optional snapshot of queued command IDs to coalesce, guarding against concurrent arrivals. */
  commandIds?: string[];
}

export interface NativeSessionSteerAllQueuedResult {
  steered: boolean;
  /** Number of queued messages coalesced (0 when the queue was empty). */
  count: number;
  /** Command IDs of the individual queued receipts cancelled and merged into the steer turn. */
  mergedCommandIds: string[];
  /** Command ID of the combined steered turn when `steered` is true. */
  commandId?: string;
  queued?: boolean;
  submitted?: boolean;
  state?: NativeCommandState;
  accepted?: boolean;
}
