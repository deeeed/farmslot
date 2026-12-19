// Serializes subscribe/unsubscribe per stream target, so a late answer of one
// `<stream-feed>` never tears down the feed another instance now owns.

export interface StreamTarget {
  slotId: string;
  platform: string;
  resourceId: string;
}

export interface FeedCoordinatorEntry {
  owner: object | null;
  seq: number;
  inFlight: number;
  tail: Promise<unknown>;
}

const feedCoordinators = new WeakMap<object, Map<string, FeedCoordinatorEntry>>();

export function getFeedCoordinator(gateway: object, target: StreamTarget): FeedCoordinatorEntry {
  const key = `${target.slotId}:${target.resourceId || target.platform || 'auto'}`;
  let byKey = feedCoordinators.get(gateway);
  if (!byKey) {
    byKey = new Map();
    feedCoordinators.set(gateway, byKey);
  }
  let entry = byKey.get(key);
  if (!entry) {
    entry = { owner: null, seq: 0, inFlight: 0, tail: Promise.resolve() };
    byKey.set(key, entry);
  }
  return entry;
}

export function enqueueFeedOp(entry: FeedCoordinatorEntry, op: () => Promise<void>): Promise<void> {
  const run = (): Promise<void> => {
    entry.inFlight++;
    let result: Promise<void>;
    try {
      result = op();
    } catch (err) {
      entry.inFlight--;
      return Promise.reject(err);
    }
    return result.finally(() => {
      entry.inFlight--;
    });
  };
  const next = entry.inFlight === 0 ? run() : entry.tail.then(run, run);
  // The caller gets the failure; the queue only waits for the end.
  entry.tail = Promise.allSettled([next]);
  return next;
}

/** The RPC fields that name a target; empty ones are omitted so the gateway resolves them. */
export function streamTargetParams(target: StreamTarget): Record<string, string> {
  return {
    slotId: target.slotId,
    ...(target.platform ? { platform: target.platform } : {}),
    ...(target.resourceId ? { resourceId: target.resourceId } : {}),
  };
}
