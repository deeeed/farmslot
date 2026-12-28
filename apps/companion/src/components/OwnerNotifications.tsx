import { useEffect } from 'react';

import { Events, type NativeSessionQuotaStoppedPayload } from '@farmslot/protocol';

import { notifyQuotaStopped } from '../lib/notifications';
import { useConnectionStore } from '../store/connection';

import { PRPushRegistration } from './PRPushRegistration';

/** Tells the chat's owner when auto-resume used up its retries on a rate-limited chat. */
function QuotaStopNotifications() {
  const client = useConnectionStore((state) => state.client);
  useEffect(
    () =>
      client?.subscribe(Events.NATIVE_SESSION_QUOTA_STOPPED, (payload) => {
        notifyQuotaStopped(payload as NativeSessionQuotaStoppedPayload).catch((error: unknown) =>
          console.warn('[quota-stop] notification not shown:', error),
        );
      }),
    [client],
  );
  return null;
}

/** Notifications meant for the signed-in person, whatever screen is open. */
export function OwnerNotifications() {
  return (
    <>
      <PRPushRegistration />
      <QuotaStopNotifications />
    </>
  );
}
