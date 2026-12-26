import { randomUUID } from 'node:crypto';
import { open, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Run } from '@farmslot/protocol';
import { decisionHistoryFile } from '@farmslot/run-bundle';

import { captureRunResources, publishRunResources } from '../../resources/run-changes.js';
import { isLeakedGatewayTestRun } from '../test-run-leak.js';

import { beginColdPeek, endColdPeek } from './cold-values.js';
import { isSyntheticLeak, quarantineRunFile } from './leak-detection.js';
import { ensureDir, isProductionRunsDir, runsDirectory } from './paths.js';
import { removeLiveRun, runs } from './state.js';

/** Per-run write chain so background and awaitable persists cannot reorder renames. */
const runPersistChains = new Map<string, Promise<void>>();
/**
 * Runs whose update waits on one durable write (`persistRunCommit`): the run as it was, which
 * every other write of the run records until that write lands.
 */
const commitsInFlight = new Map<string, { prior: Run; own?: Run }>();

/**
 * The run as its record says, for readers that must not act on an update before it is durable
 * (slot release): during an in-flight commit, the run as it was.
 */
export function runAsRecorded(id: string): Run | undefined {
  return commitsInFlight.get(id)?.prior ?? runs.get(id);
}

/**
 * What a write of `snapshot` records, read as it is serialized. During an in-flight commit a
 * write of the live run records the run as it was; a write of its own snapshot also keeps the
 * fields that snapshot changed. Other changes made in memory meanwhile reach disk with the
 * commit's own write, or with the write that follows it.
 */
function recordedBody(run: Run, snapshot: Run): Run {
  const commit = commitsInFlight.get(run.id);
  if (!commit || snapshot === commit.own) return snapshot;
  if (snapshot === run) return commit.prior;
  const own = Object.entries(snapshot).filter(([key, value]) => value !== run[key as keyof Run]);
  return { ...commit.prior, ...Object.fromEntries(own) };
}

export async function persistBody(
  run: Run,
  snapshot: Run = run,
  requireDurable = false,
): Promise<void> {
  if (isProductionRunsDir() && (isLeakedGatewayTestRun(run) || isSyntheticLeak(run))) {
    if (requireDurable) throw new Error('Claim override requires a durable run record.');
    console.warn(
      `[run-store] refusing to persist leaked test fixture run ${run.id} to production .runs/`,
    );
    return;
  }
  await ensureDir();
  const filePath = path.join(runsDirectory(), `${run.id}.json`);
  if (runs.get(run.id) !== run) return;
  // Atomic write: tmp + rename. Crash mid-write leaves the prior file intact instead
  // of truncating it — recoverActiveRuns can keep hydrating on restart.
  // Tmp suffix includes pid + random to avoid collisions across concurrent writers
  // (same reason ea0e8f6 scoped fleet-cache tmp files).
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  // Snapshot at write time so a later in-memory mutation cannot land an older
  // serialized body after a newer persistRunNow (chain still serializes, but
  // capture the object state this call intends to flush).
  const body = recordedBody(run, snapshot);
  let payload: string;
  beginColdPeek();
  try {
    payload = JSON.stringify(body, null, 2);
  } finally {
    endColdPeek();
  }
  await writeFile(tmpPath, payload, {
    encoding: 'utf-8',
    ...(run.transport === 'native' ? { mode: 0o600 } : {}),
  });
  if (run.transport === 'native' || requireDurable) {
    const file = await open(tmpPath, 'r');
    try {
      await file.sync();
    } finally {
      await file.close();
    }
  }
  if (runs.get(run.id) !== run) {
    try {
      await unlink(tmpPath);
    } catch (err) {
      console.warn(
        `[run-store] failed to remove stale temp file ${tmpPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return;
  }
  await rename(tmpPath, filePath);
  if (run.transport === 'native' || requireDurable) {
    const directory = await open(runsDirectory(), 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
}

export async function enqueueRunWrite(id: string, write: () => Promise<void>): Promise<void> {
  const prev = runPersistChains.get(id) ?? Promise.resolve();
  const next = prev.then(write, write);
  runPersistChains.set(id, next);
  try {
    await next;
  } finally {
    if (runPersistChains.get(id) === next) {
      runPersistChains.delete(id);
    }
  }
}

function enqueueRunPersist(run: Run): Promise<void> {
  return enqueueRunWrite(run.id, () => persistBody(run));
}

/**
 * Write `run` as the one durable record of an update already applied in memory, with `prior`
 * standing in for it in every other write until this one lands. When it fails, `rollback`
 * puts memory back before any other write can record the failed update.
 */
export async function persistRunCommit(
  run: Run,
  prior: Run,
  reason: string,
  rollback: () => void,
): Promise<void> {
  const commit: { prior: Run; own?: Run } = { prior };
  commitsInFlight.set(run.id, commit);
  try {
    await enqueueRunWrite(run.id, async () => {
      commit.own = { ...run };
      await persistBody(run, commit.own);
      if (commitsInFlight.get(run.id) === commit) commitsInFlight.delete(run.id);
    });
  } catch (err) {
    rollback();
    if (commitsInFlight.get(run.id) === commit) commitsInFlight.delete(run.id);
    // Record the run as put back: a write that failed after its rename, or a change made in
    // memory meanwhile, must not be left as what disk says.
    persistRunBackground(run, `${reason} (put back)`);
    console.warn(
      `[run-store] failed to persist run ${run.id} after ${reason}: ${err instanceof Error ? err.message : String(err)}`,
    );
    throw err;
  }
}

export function persistRunBackground(run: Run, reason: string): void {
  void enqueueRunPersist(run).catch((err) => {
    console.warn(
      `[run-store] failed to persist run ${run.id} after ${reason}: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
}

/**
 * Await durable write of a run (atomic tmp+rename). Used by the dispatch-queue
 * claim handoff so createRun is on disk before the queue row is dropped.
 * Serialized per run id with background persists.
 */
export async function persistRunNow(
  run: Run,
  reason = 'explicit',
  requireDurable = false,
): Promise<void> {
  try {
    await enqueueRunWrite(run.id, () => persistBody(run, run, requireDurable));
  } catch (err) {
    console.warn(
      `[run-store] failed to persist run ${run.id} after ${reason}: ${err instanceof Error ? err.message : String(err)}`,
    );
    throw err;
  }
}

/**
 * Drop a never-durable (or abandonable) in-memory Run without analytics gating.
 * Used when queue handoff fails after create but before the run file lands.
 */
export async function discardUndurableRun(id: string): Promise<void> {
  const run = runs.get(id);
  if (!run) return;
  removeLiveRun(id);
  publishRunResources(captureRunResources(run), undefined, 'deleted');
  // Behind writes already in flight: one that renames after the unlink would restore the record.
  await enqueueRunWrite(id, async () => {
    try {
      await unlink(path.join(runsDirectory(), `${id}.json`));
    } catch (err) {
      // A missing record is expected before the first persist; other failures could resurrect it.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    await rm(decisionHistoryFile(path.join(runsDirectory(), `${id}.json`)), { force: true });
  });
}

/**
 * Move a leaked run's record out of the live store. `stillLeaked` is asked again once the writes
 * queued before it have landed; returns false when the run no longer qualifies or is gone.
 */
export async function quarantineLeakedRun(
  run: Run,
  stillLeaked: (run: Run) => boolean = () => true,
): Promise<boolean> {
  const filePath = path.join(runsDirectory(), `${run.id}.json`);
  let quarantined = false;
  await enqueueRunWrite(run.id, async () => {
    if (runs.get(run.id) !== run || !stillLeaked(run)) return;
    await quarantineRunFile(run.id, filePath, run);
    // Writes queued behind this one see the run gone and leave its record in quarantine.
    removeLiveRun(run.id);
    quarantined = true;
  });
  if (quarantined) publishRunResources(captureRunResources(run), undefined, 'deleted');
  return quarantined;
}
