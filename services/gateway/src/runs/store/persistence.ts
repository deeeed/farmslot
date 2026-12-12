import { randomUUID } from 'node:crypto';
import { open, rename, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Run } from '@farmslot/protocol';
import { decisionHistoryFile } from '@farmslot/run-bundle';

import { captureRunResources, publishRunResources } from '../../resources/run-changes.js';
import { isLeakedGatewayTestRun } from '../test-run-leak.js';

import { isSyntheticLeak, quarantineRunFile } from './leak-detection.js';
import { ensureDir, isProductionRunsDir, runsDirectory } from './paths.js';
import { removeLiveRun, runs } from './state.js';

/** Per-run write chain so background and awaitable persists cannot reorder renames. */
const runPersistChains = new Map<string, Promise<void>>();

async function discardTemp(tmpPath: string): Promise<void> {
  try {
    await unlink(tmpPath);
  } catch (err) {
    console.warn(
      `[run-store] failed to remove stale temp file ${tmpPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * `inputsCurrent` runs once the body is written and synced, then `beforeRename` runs
 * synchronously immediately before the rename, so a caller's ownership check and the commit have
 * no await between them. When either throws, nothing is written.
 */
export async function persistBody(
  run: Run,
  snapshot: Run = run,
  requireDurable = false,
  beforeRename?: () => void,
  inputsCurrent?: () => Promise<void>,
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
  const payload = JSON.stringify(snapshot, null, 2);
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
    await discardTemp(tmpPath);
    return;
  }
  try {
    await inputsCurrent?.();
    beforeRename?.();
  } catch (error) {
    await discardTemp(tmpPath);
    throw error;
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

/**
 * Run `change` in the run's write turn, after every queued durable write has finished, so a
 * write's check and rename never straddle it (a replay superseding a launch's binding save).
 */
export async function inRunWriteTurn<T>(id: string, change: () => T): Promise<T> {
  let result!: T;
  await enqueueRunWrite(id, async () => {
    result = change();
  });
  return result;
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
  try {
    await unlink(path.join(runsDirectory(), `${id}.json`));
  } catch (err) {
    // A missing record is expected before the first persist; other failures could resurrect it.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  await rm(decisionHistoryFile(path.join(runsDirectory(), `${id}.json`)), { force: true });
}

export async function quarantineLeakedRun(run: Run): Promise<void> {
  const filePath = path.join(runsDirectory(), `${run.id}.json`);
  await quarantineRunFile(run.id, filePath, run);
  removeLiveRun(run.id);
  publishRunResources(captureRunResources(run), undefined, 'deleted');
}
