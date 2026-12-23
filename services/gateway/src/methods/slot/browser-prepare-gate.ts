import type { SlotPrepareParams } from '@farmslot/protocol';

import type { SlotVars } from '../../core/index.js';
import { isBrowserPlatform } from '../../runtime/screen-node-target.js';

/** Browser prepares one host runs at once; set in the pool's `env` for one host, or on the gateway. */
export const MAX_CONCURRENT_BROWSER_PREPARE = 'FARMSLOT_MAX_CONCURRENT_BROWSER_PREPARE';
const DEFAULT_MAX_CONCURRENT_BROWSER_PREPARE = 1;
/** Progress while queued, so a client's idle timeout does not end the prepare first. */
const WAIT_PROGRESS_MS = 30_000;

interface Waiter {
  slotId: string;
  limit: number;
  grant: () => void;
}
interface HostPermits {
  holders: Set<string>;
  waiting: Waiter[];
}
const hosts = new Map<string, HostPermits>();

export function maxConcurrentBrowserPrepare(vars: Pick<SlotVars, 'machineEnv'>): number {
  const raw =
    vars.machineEnv?.[MAX_CONCURRENT_BROWSER_PREPARE] ??
    process.env[MAX_CONCURRENT_BROWSER_PREPARE];
  if (raw === undefined) return DEFAULT_MAX_CONCURRENT_BROWSER_PREPARE;
  const value = Number(raw);
  if (!raw.trim() || !Number.isSafeInteger(value) || value < 1)
    throw new Error(`${MAX_CONCURRENT_BROWSER_PREPARE} must be a positive integer, got '${raw}'`);
  return value;
}

/** Hands free permits to the queue in arrival order, and forgets a host nobody uses. */
function grantNext(machine: string, host: HostPermits): void {
  while (host.waiting[0] && host.holders.size < host.waiting[0].limit)
    host.waiting.shift()?.grant();
  if (!host.holders.size && !host.waiting.length) hosts.delete(machine);
}

/**
 * Takes one of the host's browser-prepare permits, queueing until one is free. Several browser
 * builds and launches at once overload the host, and the browser compositor stalls. Slots of other
 * platforms, and a bind that runs no prepare phase, take no permit. Returns an idempotent release.
 */
export async function acquireBrowserPreparePermit(input: {
  vars: Pick<SlotVars, 'slotId' | 'machine' | 'platform' | 'machineEnv'>;
  params: Pick<SlotPrepareParams, 'bindRunId' | 'bindOnly'>;
  signal: AbortSignal;
  onStep: (detail: string) => void;
  progressMs?: number;
}): Promise<() => void> {
  const { vars, params, signal, onStep } = input;
  if (!isBrowserPlatform(vars.platform) || (params.bindRunId && params.bindOnly)) return () => {};
  if (signal.aborted) throw new Error('Prepare cancelled');
  const { machine, slotId } = vars;
  const limit = maxConcurrentBrowserPrepare(vars);
  const host = hosts.get(machine) ?? { holders: new Set(), waiting: [] };
  hosts.set(machine, host);
  const release = () => {
    if (host.holders.delete(slotId)) grantNext(machine, host);
  };
  if (!host.waiting.length && host.holders.size < limit) {
    host.holders.add(slotId);
    return release;
  }

  const startedAt = Date.now();
  const waited = () => `${Math.round((Date.now() - startedAt) / 1000)}s`;
  await new Promise<void>((resolve, reject) => {
    const settle = () => {
      clearInterval(progress);
      signal.removeEventListener('abort', cancel);
    };
    const leave = (error: unknown) => {
      settle();
      host.waiting.splice(host.waiting.indexOf(waiter), 1);
      grantNext(machine, host);
      reject(error);
    };
    const waiter: Waiter = {
      slotId,
      limit,
      grant: () => {
        settle();
        host.holders.add(slotId);
        resolve();
      },
    };
    const cancel = () => leave(new Error('Prepare cancelled'));
    // A run removed meanwhile makes the step update throw; its place in the queue goes with it.
    const report = () => {
      try {
        onStep(
          `Waiting for a browser prepare permit on ${machine} (${waited()}): ${[...host.holders].join(', ')} preparing, limit ${limit}, queue position ${host.waiting.indexOf(waiter) + 1} of ${host.waiting.length}`,
        );
      } catch (error) {
        leave(error);
      }
    };
    const progress = setInterval(report, input.progressMs ?? WAIT_PROGRESS_MS);
    host.waiting.push(waiter);
    signal.addEventListener('abort', cancel, { once: true });
    report();
  });
  try {
    onStep(`Browser prepare permit acquired on ${machine} after ${waited()}`);
  } catch (error) {
    release();
    throw error;
  }
  return release;
}
