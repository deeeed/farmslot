import { mkdir } from 'node:fs/promises';
import path from 'node:path';

import type { Run } from '@farmslot/protocol';
import { currentFarmPaths, type GatewayFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { excludeDirFromSpotlight } from '@farmslot/protocol/node/spotlight-exclude';

import { isGatewayTestProcess, isolatedTestPath } from '../../core/isolated-test-path.js';
import { assertStorageVolumePresent } from '../../core/storage-volume.js';

export { isGatewayTestProcess as shouldUseIsolatedRunsDir } from '../../core/isolated-test-path.js';

export const SESSION_ARCHIVES_DIRNAME = 'session-archives';

// Test isolation: when running under `node --test` or the repo's common
// `yarn exec tsx .../*.test.ts` command shape, redirect runsDirectory() to a
// per-process temp dir so test fixtures cannot pollute the real .runs/.
// Manual override via FARMSLOT_RUNS_DIR for cases where you want a custom
// path (CI fixtures, integration harnesses, etc.).
function resolveRunsDir(): string {
  const paths = currentFarmPaths('gateway');
  if (
    paths.layout === 'legacy' &&
    !paths.envOverrides.includes('FARMSLOT_RUNS_DIR') &&
    isGatewayTestProcess(process.env, process.argv)
  ) {
    return isolatedTestPath('farmslot-test-runs');
  }
  return paths.state.runs;
}

/** Resolved persistence root shared by run-adjacent durable journals. */
export function runsDirectory(): string {
  return resolveRunsDir();
}

export function archivedRunsDirectory(): string {
  return path.join(runsDirectory(), 'archive');
}

export function quarantineDirectory(): string {
  return path.join(runsDirectory(), 'quarantine');
}

export function isProductionRunsDir(): boolean {
  return (
    runsDirectory() ===
    currentFarmPaths('gateway', { ...process.env, FARMSLOT_RUNS_DIR: undefined }).state.runs
  );
}

export function runRecordPath(runId: string): string {
  return path.join(runsDirectory(), `${runId}.json`);
}

function runStatePaths() {
  const paths = currentFarmPaths('gateway');
  return paths.layout === 'legacy' && runsDirectory() !== paths.state.runs
    ? { ...paths.state, sessionArchives: path.join(runsDirectory(), SESSION_ARCHIVES_DIRNAME) }
    : paths.state;
}

/** Run-owned opaque runner transcript snapshot. Next to `.runs/`, not inside the run JSON. */
export function runSessionArchiveDir(runId: string): string {
  return path.join(runStatePaths().sessionArchives, runId);
}

function allowNestedUnderCheckout(paths: GatewayFarmPaths): boolean {
  return paths.layout === 'legacy' && !paths.envOverrides.includes('FARMSLOT_RUNS_DIR');
}

export async function ensureSessionArchiveDir(destDir: string): Promise<void> {
  await mkdir(destDir, { recursive: true });
  const paths = currentFarmPaths('gateway');
  excludeDirFromSpotlight(runStatePaths().sessionArchives, {
    allowAncestorGit: allowNestedUnderCheckout(paths),
  });
}

export async function ensureDir(): Promise<void> {
  const dir = runsDirectory();
  const paths = currentFarmPaths('gateway');
  assertStorageVolumePresent(dir);
  if (!paths.envOverrides.includes('FARMSLOT_RUNS_DIR')) {
    await mkdir(dir, { recursive: true });
    excludeDirFromSpotlight(dir, { allowAncestorGit: allowNestedUnderCheckout(paths) });
    return;
  }
  // A configured root is created only inside an existing parent: recreating the missing
  // parents of an unmounted volume would put the farm's runs on the internal disk.
  await mkdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') return;
    if (error.code === 'ENOENT' || error.code === 'EACCES')
      throw new Error(
        `FARMSLOT_RUNS_DIR ${dir} cannot be created: its parent is missing or not writable (is its volume mounted?)`,
      );
    throw error;
  });
  excludeDirFromSpotlight(dir);
}

export const taskDirectoryOf = (taskFile: string): string => path.resolve(path.dirname(taskFile));

/** Every task directory a run names: its task, its active task and its agents' tasks. */
export function runTaskDirectories(run: Run): string[] {
  return [run.taskFile, run.activeTaskFile, ...(run.agentContexts ?? []).map((c) => c.taskFile)]
    .filter((file): file is string => typeof file === 'string')
    .map(taskDirectoryOf);
}
