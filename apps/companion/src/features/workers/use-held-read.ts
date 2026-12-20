import { useRef } from 'react';

import type { ResourceQuery, ResourceQueryState } from '@farmslot/protocol/client-cache';

import { useResourceQuery } from '../../hooks/useResourceQuery';

/**
 * The last value seen while `active`. Blur drops a subscription, not the rows: the hidden tab
 * keeps its last list, so coming back does not rebuild every row while the reread is in flight.
 * The ref only ever holds a value this render already has, so writing it here is safe.
 */
export function useLastActive<T>(active: boolean, live: T): T {
  const last = useRef(live);
  if (active) last.current = live;
  return last.current;
}

/** Observes `query` only while `active`, holding its last state after. */
export function useHeldRead<T>(
  active: boolean,
  query: ResourceQuery<T> | undefined,
): ResourceQueryState<T> {
  return useLastActive(active, useResourceQuery(active ? query : undefined));
}
