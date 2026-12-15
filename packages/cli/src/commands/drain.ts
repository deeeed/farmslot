// drain.ts: wait for a gateway or node drain, and never leave one stranded on failure.
import { setTimeout as sleep } from 'node:timers/promises';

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

/**
 * Begin the drain and wait until nothing disruptive is in flight. On timeout, SIGINT or
 * SIGTERM the drain is cancelled before this throws, so admissions reopen.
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
  let status: DrainStatus | undefined;
  try {
    status = await call('begin', { reason, ttlSec: timeoutSec + TTL_MARGIN_SEC });
    const deadline = Date.now() + timeoutSec * 1000;
    while (!status.drained) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`did not drain within ${timeoutSec}s`);
      await sleep(Math.min(POLL_MS, left), undefined, { signal: interrupt.signal });
      status = await call('status');
    }
    interrupt.signal.throwIfAborted();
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
