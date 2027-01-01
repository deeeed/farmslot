import type { NativeSessionInfo } from '@farmslot/protocol';

import { isActivelyQueuedForGeneration } from './queued-controls.js';
import type { SessionRecord } from './types.js';

function earliest(times: Iterable<string | undefined>): string | undefined {
  let first: string | undefined;
  for (const at of times) if (at && (!first || at < first)) first = at;
  return first;
}

/**
 * When the oldest open request was asked and the oldest queued input was queued, so a
 * supervisor can tell a stalled session from a busy one. Computed for list rows only.
 */
export function waitingSince(
  record: Pick<SessionRecord, 'pendingRequests' | 'commands' | 'info'>,
): Pick<NativeSessionInfo, 'pendingRequestSince' | 'pendingRequestId' | 'queuedInputSince'> {
  const openRequests = [...record.pendingRequests.values()].filter(
    (request) => Boolean(request.request) && !request.responseState,
  );
  const pendingRequestSince = earliest(openRequests.map((request) => request.at));
  const pendingRequestId = openRequests.find((pending) => pending.at === pendingRequestSince)
    ?.request?.id;
  const queuedInputSince = earliest(
    [...record.commands.queuedValues()]
      .filter((command) => isActivelyQueuedForGeneration(record, command))
      .map((command) => command.queuedAt),
  );
  return {
    ...(pendingRequestSince ? { pendingRequestSince } : {}),
    ...(pendingRequestId ? { pendingRequestId } : {}),
    ...(queuedInputSince ? { queuedInputSince } : {}),
  };
}
