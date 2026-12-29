import { canActOn } from '@farmslot/protocol/client-cache';

import { useConnectionStore } from '../store/connection';

import { nativeDecisionsQuery } from './gateway-run-sync';
import { getResourceCache } from './resource-cache';

/**
 * The reread a submit waits for: buttons stay enabled while a live update rereads the decisions,
 * but sending still needs the current ones. Undefined when nothing is due, or when the held
 * decisions cannot be acted on at all; the submit's own checks then answer.
 */
export function pendingDecisionRead(): Promise<unknown> | undefined {
  const cache = getResourceCache();
  const held = cache?.read(nativeDecisionsQuery);
  const connected = useConnectionStore.getState().client?.connectionState === 'connected';
  if (!cache || held?.status !== 'stale' || !canActOn(held, connected)) return undefined;
  return cache.retry(nativeDecisionsQuery);
}

/**
 * Runs `submit` on current decisions: at once when they are, else after the due reread. A failed
 * reread still runs it, so its freshness check reports why nothing was sent.
 */
export function onCurrentDecisions<Args extends unknown[]>(
  submit: (...args: Args) => void,
): (...args: Args) => void {
  return (...args) => {
    const run = () => submit(...args);
    const read = pendingDecisionRead();
    if (read) void read.then(run, run);
    else run();
  };
}
