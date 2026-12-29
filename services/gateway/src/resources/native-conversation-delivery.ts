/**
 * Paces a conversation for viewers across a network. Gathering updates per viewer is an idea from
 * T3 Code (https://github.com/pingdotgg/t3code, MIT License, Copyright (c) 2026 T3 Tools Inc.), with
 * thanks; none of its source is copied.
 */
import type { NativeConversationUpdate } from '@farmslot/protocol';

/**
 * How long a remote viewer's updates gather before one frame carries them. Each frame wakes a
 * phone's radio, and 10 a second still reads as live. The host already gathers for 16 ms, which is
 * all a viewer on this machine waits.
 */
export const REMOTE_DELIVERY_WINDOW_MS = 100;
/** Enough gathered to send at once. */
export const REMOTE_FLUSH_BYTES = 64 * 1024;

/** Joins neighbouring deltas into one: every event in order, and the newest of everything else. */
export function gatherUpdates(
  updates: readonly NativeConversationUpdate[],
): NativeConversationUpdate[] {
  const gathered: NativeConversationUpdate[] = [];
  for (const update of updates) {
    const last = gathered.at(-1);
    if (last?.kind === 'delta' && update.kind === 'delta')
      gathered[gathered.length - 1] = {
        ...update,
        page: {
          ...last.page,
          ...update.page,
          events: [...last.page.events, ...update.page.events],
        },
      };
    else gathered.push(update);
  }
  return gathered;
}
