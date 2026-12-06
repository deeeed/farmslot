import fs from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import type { Run } from '@farmslot/protocol';
import { decisionHistoryFile, mergeDecisionHistoryFile } from '@farmslot/run-bundle';

import { isLeakedGatewayTestRun } from '../test-run-leak.js';

import { quarantineDirectory } from './paths.js';

// Synthetic-run detector. Test fixtures call createRun() directly, which
// writes to the shared runsDirectory(). When `t.after(cleanupRun)` hooks don't fire
// (test crash, abort, process kill) the fixtures stay on disk forever. The
// shape is unambiguous: status=done with no slot, no runner, every step still
// pending, no task files/PR/decisions, and near-zero lifetime. Quarantine these
// instead of silently deleting possible evidence.
export function isSyntheticLeak(run: Run): boolean {
  if (run.status !== 'done') return false;
  if (run.slotId !== null && run.slotId !== undefined) return false;
  if (run.metrics?.runner) return false;
  if (run.taskFile || run.activeTaskFile) return false;
  if (run.prNumber !== undefined && run.prNumber !== null) return false;
  if ((run.decisions ?? []).length > 0) return false;
  if (run.decisionHistoryCount) return false;
  if (run.steps.length === 0 || !run.steps.every((s) => s.status === 'pending')) return false;
  if (!run.createdAt || !run.completedAt) return false;
  const createdAt = Date.parse(run.createdAt);
  const completedAt = Date.parse(run.completedAt);
  if (!Number.isFinite(createdAt) || !Number.isFinite(completedAt)) return false;
  return completedAt >= createdAt && completedAt - createdAt <= 5 * 60 * 1000;
}

export function syntheticLeakPurgeEnabled(): boolean {
  return process.env.FARMSLOT_PURGE_SYNTHETIC_LEAKS === '1';
}

export function isRunStoreLeak(run: Run): boolean {
  return isSyntheticLeak(run) || isLeakedGatewayTestRun(run);
}

export async function quarantineRunFile(id: string, filePath: string, run?: Run): Promise<void> {
  await mkdir(quarantineDirectory(), { recursive: true });
  const dst = path.join(quarantineDirectory(), `${id}-${Date.now()}.json`);
  const sourceHistory = decisionHistoryFile(filePath);
  mergeDecisionHistoryFile(sourceHistory, decisionHistoryFile(dst));
  try {
    fs.renameSync(filePath, dst);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    if (!run) throw err;
    // A missing source record can still have a latest in-memory snapshot to preserve.
    fs.writeFileSync(dst, JSON.stringify(run, null, 2), 'utf-8');
  }
  fs.rmSync(sourceHistory, { force: true });
  console.warn(`[run-store] quarantined synthetic/leaked run ${id} -> ${dst}`);
}
