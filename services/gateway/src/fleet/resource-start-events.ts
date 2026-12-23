// resource-start-events.ts — a slot's stopped resource was observed up, so health saved for the
// slot before then no longer describes it.
type SlotResourceStartedListener = (slotId: string) => void;
const listeners = new Set<SlotResourceStartedListener>();

export function onSlotResourceStarted(listener: SlotResourceStartedListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function slotResourceStarted(slotId: string): void {
  for (const listener of listeners) listener(slotId);
}
