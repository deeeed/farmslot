import type { NativeSessionEvent } from '@farmslot/protocol';

import type { WorkerEventSource } from './worker-history.js';

/** Events held in one array, by position. */
export const workerEventArray =
  (events: readonly NativeSessionEvent[]): WorkerEventSource =>
  (after, end, limit) =>
    events.slice(after, Math.min(after + limit, end));
