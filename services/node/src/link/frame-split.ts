import { NodeLinkFailure } from '@farmslot/protocol';

import type { NodeLinkReplay } from './replay.js';

/** A larger event would hold up the keys and heartbeats that share its socket. */
export const MAX_STREAM_EVENT_BYTES = 48 * 1024;
/** What the event adds around the frame that the journal measures. */
const EVENT_BYTES = 80;
const MAX_FRAME_CHARACTERS = 32 * 1024;

/**
 * Appends the next part of `data`, halved until it stays within the limit as it is sent, and
 * returns it. Ordinary output fits at once; characters that grow in JSON take a shorter part.
 */
export function appendNextFrame<Payload>(
  journal: NodeLinkReplay<Payload>,
  data: string,
  start: number,
  payload: (text: string) => Payload,
): string {
  for (let length = MAX_FRAME_CHARACTERS; length > 1; length /= 2) {
    let end = Math.min(data.length, start + length);
    if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1])) end--;
    const text = data.slice(start, end);
    if (journal.tryAppend(payload(text), MAX_STREAM_EVENT_BYTES - EVENT_BYTES)) return text;
  }
  throw new NodeLinkFailure('FRAME_TOO_LARGE', 'Stream identifiers leave no room for output.');
}
