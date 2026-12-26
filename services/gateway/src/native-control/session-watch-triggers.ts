// Trigger checks for event-driven session watches: run lifecycle states and PR signals.
import { createHash } from 'node:crypto';

import {
  type NativeSessionWatchSpec,
  type PRMonitorSignal,
  watchesPrSignals,
} from '@farmslot/protocol';

import type { RunTransition } from '../runs/store/run-observers.js';

import { evaluatePrTrigger } from './session-watch-pr-triggers.js';
import type { StoredSessionWatch, WatchRequester } from './session-watches-store.js';

export type WatchRunSnapshot = RunTransition;

export interface WatchPrSnapshot {
  state: string;
  /** gh check buckets: pass, fail, pending, skipping, cancel. Undefined when checks were unreadable. */
  buckets?: string[];
  /** The head commit the state was read at. */
  head?: string;
  /** Changes whenever any check reruns, so a persistent watch sees each settlement once. */
  ciRevision?: string;
  /** Outstanding review, feedback and conflict signals from the requester's PR monitor. */
  signals?: readonly PRMonitorSignal[];
  /** When those signals were observed. */
  signalsAt?: string;
}

export interface WatchTriggerHit {
  /** Absent: only `patch` is recorded and nobody is woken. */
  reason?: string;
  /** False keeps the watch armed for the next signal. */
  final: boolean;
  /** Watch fields that must commit together with the wake. */
  patch?: Partial<StoredSessionWatch>;
}

export interface WatchTriggerPorts {
  readRun(runId: string): Promise<WatchRunSnapshot | undefined>;
  readPr(
    repo: string,
    number: number,
    requester?: WatchRequester,
  ): Promise<WatchPrSnapshot | undefined>;
  now(): number;
}

function ciRevision(head: unknown, checks: readonly Record<string, unknown>[]): string {
  const rows = checks.map(({ name, bucket, startedAt, completedAt, link }) =>
    JSON.stringify([name, bucket, startedAt, completedAt, link]),
  );
  return createHash('sha256')
    .update([String(head), ...rows.sort()].join('\n'))
    .digest('hex');
}

/** A merged or closed PR still settles its watches when its checks cannot be read. */
export function settlePrSnapshot(
  view: PromiseSettledResult<Record<string, unknown>>,
  checks: PromiseSettledResult<readonly Record<string, unknown>[]>,
): WatchPrSnapshot {
  if (view.status === 'rejected') throw view.reason;
  const state = typeof view.value.state === 'string' ? view.value.state : '';
  const { headRefOid } = view.value;
  const base = { state, ...(typeof headRefOid === 'string' ? { head: headRefOid } : {}) };
  if (checks.status === 'rejected') return base;
  const buckets = checks.value.flatMap((check) =>
    typeof check.bucket === 'string' ? [check.bucket] : [],
  );
  return { ...base, buckets, ciRevision: ciRevision(headRefOid, checks.value) };
}

export function runReason(
  spec: Extract<NativeSessionWatchSpec, { kind: 'run' }>,
  run: WatchRunSnapshot | undefined,
): string | undefined {
  const wantsArchived = spec.states.includes('archived');
  if (!run) return wantsArchived ? `run ${spec.runId} is no longer in the run store` : undefined;
  const title = run.title ? ` (${run.title.slice(0, 80)})` : '';
  if (spec.states.includes('needs-decision') && run.pendingDecision) {
    const { type, title: asked } = run.pendingDecision;
    return `run ${spec.runId} needs a decision: ${type} "${asked.slice(0, 120)}"${title}`;
  }
  if (!run.heldByEngine && spec.states.some((state) => state === run.status))
    return `run ${spec.runId} reached ${run.status}${title}`;
  if (wantsArchived && run.archived) return `run ${spec.runId} was archived${title}`;
  return undefined;
}

/** The wake when the watched condition holds now, else undefined. */
export async function evaluateWatchTrigger(
  watch: StoredSessionWatch,
  ports: WatchTriggerPorts,
): Promise<WatchTriggerHit | undefined> {
  const { spec } = watch;
  if (spec.kind === 'run') {
    const reason = runReason(spec, await ports.readRun(spec.runId));
    return reason ? { reason, final: true } : undefined;
  }
  if (spec.kind !== 'pr') return undefined;
  const requester = watchesPrSignals(spec) ? watch.requestedBy : undefined;
  const pr = await ports.readPr(spec.repo, spec.number, requester);
  return pr && evaluatePrTrigger(watch, spec, pr, ports.now());
}
