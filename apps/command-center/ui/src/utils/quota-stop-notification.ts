import { Events, type NativeSessionQuotaStoppedPayload } from '@farmslot/protocol';

import { gateway } from '../gateway-client.js';

import { notify } from './notifications.js';

/** Tells the chat's owner when auto-resume used up its retries on a rate-limited chat. */
export function startQuotaStopNotifications(): () => void {
  return gateway.subscribe<NativeSessionQuotaStoppedPayload>(
    Events.NATIVE_SESSION_QUOTA_STOPPED,
    ({ sessionId, executionNodeId, message }) =>
      notify('Rate-limited chat stopped', {
        body: message,
        tag: `quota-stopped:${sessionId}`,
        route: `#native?sessionId=${encodeURIComponent(sessionId)}&executionNodeId=${encodeURIComponent(executionNodeId)}`,
      }),
  );
}
