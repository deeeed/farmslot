import { useSyncExternalStore } from 'react';

import { NativeSendQueue } from '@farmslot/protocol/native-session-models/queued-followups';

/** Every conversation's sends: one that is left keeps sending what was queued there. */
export const nativeSends = new NativeSendQueue();

/** A send's answer changes no React state; the outbox rows read it from the queue. */
export function useNativeSendUpdates(): void {
  useSyncExternalStore(
    nativeSends.subscribe,
    () => nativeSends.revision,
    () => 0,
  );
}
