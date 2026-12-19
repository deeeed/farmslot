// Trigger checks for event-driven session watches: run lifecycle states and PR CI/merge settlement.
import type { NativeSessionWatchSpec } from '@farmslot/protocol';

export interface WatchRunSnapshot {
  status: string;
  /** Archived, or no longer in the live run store. */
  archived: boolean;
  title?: string;
}

export interface WatchPrSnapshot {
  state: string;
  /** gh check buckets: pass, fail, pending, skipping, cancel. */
  buckets: string[];
}

export interface WatchTriggerPorts {
  readRun(runId: string): Promise<WatchRunSnapshot | undefined>;
  readPr(repo: string, number: number): Promise<WatchPrSnapshot | undefined>;
}

function runReason(
  spec: Extract<NativeSessionWatchSpec, { kind: 'run' }>,
  run: WatchRunSnapshot | undefined,
): string | undefined {
  const wantsArchived = spec.states.includes('archived');
  if (!run) return wantsArchived ? `run ${spec.runId} is no longer in the run store` : undefined;
  const title = run.title ? ` (${run.title.slice(0, 80)})` : '';
  if (spec.states.some((state) => state === run.status))
    return `run ${spec.runId} reached ${run.status}${title}`;
  if (wantsArchived && run.archived) return `run ${spec.runId} was archived${title}`;
  return undefined;
}

export function summarizeCheckBuckets(buckets: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const bucket of buckets) counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  return [...counts.entries()].map(([bucket, count]) => `${count} ${bucket}`).join(', ');
}

function prReason(
  spec: Extract<NativeSessionWatchSpec, { kind: 'pr' }>,
  pr: WatchPrSnapshot | undefined,
): string | undefined {
  if (!pr) return undefined;
  const ref = `PR ${spec.repo}#${spec.number}`;
  const state = pr.state.toUpperCase();
  // A merged or closed PR never settles again, so every watch on it ends here.
  if (state === 'MERGED') return `${ref} merged`;
  if (state === 'CLOSED') return `${ref} closed without merging`;
  if (
    spec.on.includes('ci-settled') &&
    pr.buckets.length > 0 &&
    !pr.buckets.some((bucket) => bucket === 'pending')
  )
    return `${ref} CI settled (${summarizeCheckBuckets(pr.buckets)})`;
  return undefined;
}

/** The wake reason when the watched condition holds now, else undefined. */
export async function evaluateWatchTrigger(
  spec: NativeSessionWatchSpec,
  ports: WatchTriggerPorts,
): Promise<string | undefined> {
  if (spec.kind === 'run') return runReason(spec, await ports.readRun(spec.runId));
  if (spec.kind === 'pr') return prReason(spec, await ports.readPr(spec.repo, spec.number));
  return undefined;
}
