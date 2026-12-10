import { Events, type NativeConversationUpdate } from '@farmslot/protocol';

export interface SerializedUpdate {
  json: string;
  bytes: number;
}

/** Each update's JSON and size, serialized once and shared by every viewer of its source. */
const updateJson = new WeakMap<NativeConversationUpdate, SerializedUpdate>();

export function serializedUpdate(update: NativeConversationUpdate): SerializedUpdate {
  let entry = updateJson.get(update);
  if (!entry) {
    const json = JSON.stringify(update);
    entry = { json, bytes: Buffer.byteLength(json) };
    updateJson.set(update, entry);
  }
  return entry;
}

export function serializedUpdateBytes(update: NativeConversationUpdate): number {
  return serializedUpdate(update).bytes;
}

/** A viewer's payload, `{...update, subscriptionId}`, spliced onto the shared update JSON. */
export function viewerUpdatePayload(updateJsonText: string, subscriptionId: string): string {
  return `${updateJsonText.slice(0, -1)},"subscriptionId":${JSON.stringify(subscriptionId)}}`;
}

/** Event frame bytes around a payload of `{...update, subscriptionId}`, plus the prior margin. */
export function updateFrameOverhead(subscriptionId: string): number {
  return (
    Buffer.byteLength(
      JSON.stringify({
        type: 'event',
        event: Events.NATIVE_SESSION_DELTA,
        payload: { subscriptionId },
      }),
    ) + 64
  );
}
