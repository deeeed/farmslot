import type { NativeSessionInfo } from '@farmslot/protocol';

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
  record: Pick<SessionRecord, 'pendingRequests' | 'commands'>,
): Pick<NativeSessionInfo, 'pendingRequestSince' | 'queuedInputSince'> {
  const pendingRequestSince = earliest(
    [...record.pendingRequests.values()].map((request) => request.at),
  );
  // Queued input drains in order, so the oldest queued command is among the recent receipts.
  const queuedInputSince = earliest(
    [...record.commands.recentValues()]
      .filter((command) => command.queued && !command.submitted && command.state === 'pending')
      .map((command) => command.queuedAt),
  );
  return {
    ...(pendingRequestSince ? { pendingRequestSince } : {}),
    ...(queuedInputSince ? { queuedInputSince } : {}),
  };
}
