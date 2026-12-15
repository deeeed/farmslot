// drain.ts: wait for a gateway or node drain, and never leave one stranded on failure.
import timers from 'node:timers/promises';

import type {
  DrainAction,
  DrainBlocker,
  GatewayDrainStatusResult,
  NodeDrainStatusResult,
} from '@farmslot/protocol';

import type { GatewayClient } from '../gateway-client.js';

export const DEFAULT_DRAIN_TIMEOUT_SEC = 300;
const POLL_MS = 1_000;
/** The server-side TTL outlives the wait, so only a crashed caller ever relies on it. */
const TTL_MARGIN_SEC = 600;

type DrainStatus = GatewayDrainStatusResult | NodeDrainStatusResult;

export class DrainFailedError extends Error {
  constructor(
    message: string,
    readonly status: DrainStatus | undefined,
  ) {
    super(message);
    this.name = 'DrainFailedError';
  }
}

export function parseDrainTimeout(value: string | undefined): number {
  const sec = Number(value ?? DEFAULT_DRAIN_TIMEOUT_SEC);
  if (!Number.isInteger(sec) || sec <= 0)
    throw new Error(`--drain-timeout must be a positive whole number of seconds (got ${value})`);
  return sec;
}

export function describeBlockers(status: DrainStatus | undefined): string {
  if (!status) return '';
  const rows = status.blocking.map(
    (b: DrainBlocker) =>
      `  run ${b.runId} step ${b.step}${b.machine ? ` on ${b.machine}` : ''} since ${b.startedAt}`,
  );
  if ('daemonUnavailable' in status && status.daemonUnavailable)
    rows.push(`  ${status.daemonUnavailable}`);
  if ('node' in status && status.node && !status.node.drained)
    rows.push(
      `  node ${status.machine}: ${status.node.activeExecs} exec(s), ${status.node.activeNodeLinkCommands} node-link command(s) active`,
    );
  return rows.length ? `\nStill blocking:\n${rows.join('\n')}` : '';
}

export type DrainCall = (
  action: DrainAction,
  extra?: { reason?: string; ttlSec?: number },
) => Promise<DrainStatus>;

export function gatewayDrainCall(client: GatewayClient): DrainCall {
  return (action, extra) =>
    client.call<GatewayDrainStatusResult>('gateway.drain', { action, ...extra });
}

export function nodeDrainCall(client: GatewayClient, machine: string): DrainCall {
  return (action, extra) =>
    client.call<NodeDrainStatusResult>('node.drain', { machine, action, ...extra });
}

// Called through the module object so a test's mock clock (node:test mock.timers) drives it.
const sleep: typeof timers.setTimeout = (...args) => timers.setTimeout(...args);

/** Settle `work` before `deadline`, or fail; an interrupt rejects through `signal`. */
async function beforeDeadline<T>(
  work: Promise<T>,
  deadline: number,
  timeoutSec: number,
  signal: AbortSignal,
): Promise<T> {
  const expired = () => new Error(`did not drain within ${timeoutSec}s`);
  const left = deadline - Date.now();
  if (left <= 0) throw expired();
  const settled = new AbortController();
  try {
    return await Promise.race([
      work,
      sleep(left, undefined, { signal: AbortSignal.any([signal, settled.signal]) }).then(() => {
        throw expired();
      }),
    ]);
  } finally {
    settled.abort();
  }
}

/**
 * Begin the drain and wait until nothing disruptive is in flight. One deadline covers the
 * begin call and every status poll; on timeout, SIGINT or SIGTERM the drain is cancelled
 * before this throws, so admissions reopen and a late answer never counts as drained.
 */
export async function waitForDrain(
  call: DrainCall,
  label: string,
  timeoutSec: number,
  reason = 'farmslot pre-restart drain',
): Promise<DrainStatus> {
  const interrupt = new AbortController();
  const onSignal = (signal: NodeJS.Signals) =>
    interrupt.abort(new Error(`interrupted by ${signal}`));
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const deadline = Date.now() + timeoutSec * 1000;
  const bounded = <T>(work: Promise<T>) =>
    beforeDeadline(work, deadline, timeoutSec, interrupt.signal);
  let status: DrainStatus | undefined;
  try {
    status = await bounded(call('begin', { reason, ttlSec: timeoutSec + TTL_MARGIN_SEC }));
    while (!status.drained) {
      const pause = Math.max(0, Math.min(POLL_MS, deadline - Date.now()));
      await bounded(sleep(pause, undefined, { signal: interrupt.signal }));
      status = await bounded(call('status'));
    }
    return status;
  } catch (error) {
    const cause = interrupt.signal.aborted ? interrupt.signal.reason : error;
    const why = cause instanceof Error ? cause.message : String(cause);
    let cancelled = 'drain cancelled; admissions reopened';
    try {
      await call('cancel');
    } catch (cancelError) {
      cancelled = `drain cancel FAILED (${cancelError instanceof Error ? cancelError.message : String(cancelError)}); it expires on its own at ${status?.expiresAt ?? 'its TTL'}`;
    }
    throw new DrainFailedError(`${label} ${why}; ${cancelled}${describeBlockers(status)}`, status);
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}
