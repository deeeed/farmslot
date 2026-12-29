import type { Run, RunGetResult } from '@farmslot/protocol';
import { canActOn, resourceQuery } from '@farmslot/protocol/client-cache';

import { useConnectionStore } from '../store/connection';

import { nativeDecisionsQuery } from './gateway-run-sync';
import { getResourceCache } from './resource-cache';
import { assertNativeDecisionReady, assertNativeRunReady } from './run-collections';

/**
 * The rereads a submit waits for: buttons stay enabled while a live update rereads the decisions
 * and the gate's run, but sending needs both as they are now. Undefined when nothing is due, or
 * when the held data cannot be acted on at all. A failed reread is left to the submit's own checks.
 */
function pendingGateReads(runId: string | null | undefined): Promise<unknown> | undefined {
  const cache = getResourceCache();
  const connected = useConnectionStore.getState().client?.connectionState === 'connected';
  if (!cache) return undefined;
  const runs = runId ? [resourceQuery<RunGetResult>('run.get', { runId })] : [];
  const due = [nativeDecisionsQuery, ...runs].filter((query) => {
    const held = cache.read<unknown>(query);
    return held.status === 'stale' && canActOn(held, connected);
  });
  return due.length
    ? Promise.allSettled(due.map((query) => cache.retry<unknown>(query)))
    : undefined;
}

/** Runs `submit` on the current gate: at once when it is held, else after the due rereads. */
export function onCurrentGate<Args extends unknown[]>(
  runId: string | null | undefined,
  submit: (...args: Args) => void,
): (...args: Args) => void {
  return (...args) => {
    const reads = pendingGateReads(runId);
    if (reads) void reads.then(() => submit(...args));
    else submit(...args);
  };
}

/** Waits for the due rereads; throws unless the gate and the run on screen are still current. */
export async function requireCurrentGate(run: Run, decisionId: string): Promise<void> {
  await pendingGateReads(run.id);
  assertNativeDecisionReady(decisionId);
  assertNativeRunReady(run.id, run);
}
