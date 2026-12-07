import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';

import {
  listProjectTaskRoots,
  ORCHESTRATOR_TASK_DIR,
  resolveProjectsDir,
} from '@farmslot/protocol/node/farm-layout';

import { shouldSkipBundleFilesystemEntry } from '../copy-tree.js';

import { atomicJson, physicalBytes, readOptional } from './io.js';
import { timeBundleOp } from './timing.js';
import {
  type AcquisitionScan,
  type AcquisitionTaskDirClassifier,
  type AcquisitionTaskDirToken,
  hasCode,
  type RunBundleStore,
} from './types.js';

// A busy gateway's complete acquisition inventory can exceed thirty seconds.
export const ACQUISITION_ADMISSION_TIMEOUT_MS = 120_000;

const acquisitionScans = new Map<string, Promise<AcquisitionScan>>();

/** What a settled scan reads and keeps: one footprint per settled task dir, by its token. */
interface KeptFootprint {
  token: string;
  bytes: number;
  /** Measured since the file was last written. */
  unsaved?: true;
}

interface SettledTaskDirs {
  store: RunBundleStore;
  token: AcquisitionTaskDirToken;
  footprints: Map<string, KeptFootprint>;
  seen: Set<string>;
}

const keptFootprints = new Map<string, Promise<Map<string, KeptFootprint>>>();
const footprintSaves = new Map<string, Promise<void>>();
const legacyFootprintsRemoved = new Set<string>();

// Under usage/, which capacity accounting skips, so neither the file nor its temporary is charged.
// In its own subdirectory: scans save it outside the store lock, and a write directly in usage/
// would move the stamp the store charge cache checks.
function footprintFile(store: RunBundleStore): string {
  return path.join(store.root, 'usage', 'acquisition', 'footprints.json');
}

/** Where the footprints lived before they moved into `usage/acquisition/`; read once, never written. */
function legacyFootprintFile(store: RunBundleStore): string {
  return path.join(store.root, 'usage', 'acquisition-footprints.json');
}

/** Loaded once per process; a corrupt file only costs one walk of each settled dir. */
function loadKeptFootprints(store: RunBundleStore) {
  let kept = keptFootprints.get(store.root);
  if (!kept) {
    kept = (async () => {
      const footprints = new Map<string, KeptFootprint>();
      try {
        const parsed: unknown = JSON.parse(
          (await readOptional(footprintFile(store))) ??
            (await readOptional(legacyFootprintFile(store))) ??
            '{}',
        );
        const dirs = (parsed as { v?: unknown; dirs?: unknown }).dirs;
        if ((parsed as { v?: unknown }).v === 1 && dirs && typeof dirs === 'object')
          for (const [directory, entry] of Object.entries(dirs)) {
            const { token, bytes } = (entry ?? {}) as { token?: unknown; bytes?: unknown };
            if (typeof token === 'string' && Number.isSafeInteger(bytes) && (bytes as number) >= 0)
              footprints.set(directory, { token, bytes: bytes as number });
          }
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      return footprints;
    })();
    // A failed read (EMFILE, EIO) is retried by the next scan, not kept for the process.
    kept.catch(() => keptFootprints.delete(store.root));
    keptFootprints.set(store.root, kept);
  }
  return kept;
}

/**
 * One save at a time per store, each writing the map as it is when its turn comes, so an
 * earlier snapshot can never land over a later forget. Only the entries it wrote are clean.
 */
function saveKeptFootprints(
  store: RunBundleStore,
  footprints: Map<string, KeptFootprint>,
): Promise<void> {
  const previous = footprintSaves.get(store.root);
  const save = (async () => {
    // Wait for any earlier save to settle; its own caller handles any rejection.
    if (previous) await Promise.allSettled([previous]);
    const saved = [...footprints];
    const dirs = Object.fromEntries(
      saved.map(([directory, { token, bytes }]) => [directory, { token, bytes }]),
    );
    await atomicJson(footprintFile(store), { v: 1, dirs });
    for (const [, kept] of saved) delete kept.unsaved;
    // Saved in the new place: the old file must never be read again.
    if (!legacyFootprintsRemoved.has(store.root)) {
      await rm(legacyFootprintFile(store), { force: true });
      legacyFootprintsRemoved.add(store.root);
    }
  })();
  footprintSaves.set(store.root, save);
  return save;
}

/**
 * Drops the kept footprints of task dirs the gateway is about to write outside its runs' own
 * updates, durably, so neither a crash mid-write nor a restart can bring a stale one back. If
 * the file cannot be rewritten it is removed, and every settled dir is walked once more; only
 * when that fails too does the forget fail.
 */
export async function forgetAcquisitionFootprints(
  store: RunBundleStore,
  directories: readonly string[],
): Promise<void> {
  try {
    const footprints = await loadKeptFootprints(store);
    let changed = false;
    for (const directory of directories) changed = footprints.delete(directory) || changed;
    if (changed) await saveKeptFootprints(store, footprints);
  } catch {
    await rm(footprintFile(store), { force: true });
    await rm(legacyFootprintFile(store), { force: true });
  }
}

/**
 * A task root holds `<flow>/<task>` dirs. A settled task dir is charged the footprint kept for
 * its token; a missing or stale one is walked and kept. Live dirs are walked as before.
 */
function taskRootBytes(
  taskRoot: string,
  scan: AcquisitionScan,
  settled?: SettledTaskDirs,
): Promise<number> {
  const TASK_DEPTH = 2;
  const walking = new Map<string, string>();
  return physicalBytes(
    taskRoot,
    scan,
    settled && {
      kept: (directory, depth) => {
        if (depth !== TASK_DEPTH) return undefined;
        const token = settled.token(directory);
        if (token === undefined) return undefined;
        settled.seen.add(directory);
        const kept = settled.footprints.get(directory);
        if (kept?.token === token) {
          scan.settledDirs++;
          return kept.bytes;
        }
        walking.set(directory, token);
        return undefined;
      },
      walked: (directory, depth, bytes) => {
        const token = depth === TASK_DEPTH ? walking.get(directory) : undefined;
        walking.delete(directory);
        // A token that changed during the walk (a write began, even one already over) keeps nothing.
        if (token !== undefined && settled.token(directory) === token)
          settled.footprints.set(directory, { token, bytes, unsaved: true });
      },
    },
  );
}

/** Count every gateway acquisition tree, including preserved media of archived/deleted runs. */
async function scanAcquisitionBytes(
  root: string,
  settledBy?: { store: RunBundleStore; classify: AcquisitionTaskDirClassifier },
): Promise<AcquisitionScan> {
  const started = performance.now();
  const scan: AcquisitionScan = { bytes: 0, fileCount: 0, settledDirs: 0, durationMs: 0 };
  const settled: SettledTaskDirs | undefined = settledBy && {
    store: settledBy.store,
    token: await settledBy.classify(),
    footprints: await loadKeptFootprints(settledBy.store),
    seen: new Set(),
  };
  let bytes = 0;
  const layout = { farmslotRoot: root, projectsDir: resolveProjectsDir(root) };
  // A projects dir inside .sandbox (desktop validation) is charged once, not again below.
  const counted = new Set<string>();
  for (const { root: taskRoot } of await listProjectTaskRoots(layout)) {
    counted.add(path.resolve(taskRoot));
    bytes += await taskRootBytes(taskRoot, scan, settled);
  }
  const sandbox = async (directory: string): Promise<number> => {
    if (path.basename(directory) === ORCHESTRATOR_TASK_DIR)
      return counted.has(path.resolve(directory)) ? 0 : taskRootBytes(directory, scan, settled);
    let sum = 0;
    try {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (entry.isDirectory() && !shouldSkipBundleFilesystemEntry(entry.name, true))
          sum += await sandbox(path.join(directory, entry.name));
      }
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
    }
    return sum;
  };
  scan.bytes = bytes + (await sandbox(path.join(root, '.sandbox')));
  if (settled) {
    // A dir that went live, moved or was removed drops its footprint.
    let changed = false;
    for (const [directory, kept] of settled.footprints) {
      if (settled.seen.has(directory)) changed ||= kept.unsaved === true;
      else {
        settled.footprints.delete(directory);
        changed = true;
      }
    }
    if (changed) await saveKeptFootprints(settled.store, settled.footprints);
  }
  scan.durationMs = performance.now() - started;
  return scan;
}

/**
 * Share only an in-flight scan. Live task dirs are walked on every read; with a classifier,
 * a settled one is charged the footprint kept for its token.
 */
async function acquisitionBytesUntimed(
  root: string,
  settled?: { store: RunBundleStore; classify: AcquisitionTaskDirClassifier },
): Promise<AcquisitionScan> {
  let scan = acquisitionScans.get(root);
  if (!scan) {
    scan = scanAcquisitionBytes(root, settled).finally(() => acquisitionScans.delete(root));
    acquisitionScans.set(root, scan);
  }
  return scan;
}

export function acquisitionBytes(
  root: string,
  settled?: { store: RunBundleStore; classify: AcquisitionTaskDirClassifier },
): Promise<AcquisitionScan> {
  return timeBundleOp('acquisitionScan', () => acquisitionBytesUntimed(root, settled));
}
