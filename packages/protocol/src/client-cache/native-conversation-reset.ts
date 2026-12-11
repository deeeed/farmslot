import type { NativeSessionEvent } from '../rpc/native-session.js';

/**
 * A reconnect's reset replays events the reader already has (`shown`, from the same source). Each
 * one unchanged stays the object already shown, so a timeline that reuses rows by event identity
 * can keep those rows. Internal to the reducer, which checks the source.
 */
export function keepShownEvents(
  events: NativeSessionEvent[],
  shown: readonly NativeSessionEvent[] | undefined,
): NativeSessionEvent[] {
  if (!shown?.length) return events;
  const bySequence = new Map(shown.map((event) => [event.sequence, event]));
  return events.map((event) => {
    const old = bySequence.get(event.sequence);
    return old && old.type === event.type && JSON.stringify(old) === JSON.stringify(event)
      ? old
      : event;
  });
}
