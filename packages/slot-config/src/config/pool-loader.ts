import { readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  findSlotByRepo,
  isIgnoredPoolFile,
  linkOnlyPool,
  type PoolFileEntry,
  readPoolFiles,
} from '@farmslot/protocol/node/slot-by-repo';

import { SlotConfigError } from '../error.js';
import { machinePoolFileName, resolveMachinePoolEntry } from '../machine-pool.js';

import { currentPoolDir } from './paths.js';
import type { RawPoolJson, RawPoolSlot, ResolvedSlot, SlotPools } from './pool-types.js';
import { normalizeSlotSharedResources } from './shared-resources.js';

const MAX_AVAILABLE_SLOT_IDS = 20;

/**
 * The pool files every slot lookup reads. Each read re-checks the directory and every pool file,
 * so an operation that looks up many slots reads them once and passes them to each lookup.
 */
export function readSlotPools(): SlotPools {
  try {
    return readPoolFiles<RawPoolJson>(currentPoolDir());
  } catch {
    throw new SlotConfigError(
      'POOL_DIR_NOT_FOUND',
      `Pool directory not found: ${currentPoolDir()}`,
      {
        userAction:
          'No pools are configured. Run `farmslot project add <pack>` to register one, then `farmslot fleet refresh`. Diagnose with `farmslot doctor`.',
      },
    );
  }
}

export async function resolveSlot(
  slotId: string,
  pools: SlotPools = readSlotPools(),
): Promise<ResolvedSlot> {
  const availableSlotIds: string[] = [];
  for (const { file: poolFile, pool } of pools) {
    if (!Array.isArray(pool.slots)) continue;
    let poolInvalid = false;
    for (const s of pool.slots) {
      if (s == null) {
        // Match original try/catch tolerance: a nullish slot entry invalidates
        // this pool file so it is skipped without contributing availableSlotIds.
        poolInvalid = true;
        break;
      }
      if (s.id === slotId) {
        return { pool, poolFile, ...normalizeSlotSharedResources(pool, s) };
      }
    }
    if (poolInvalid) continue;
    for (const s of pool.slots) availableSlotIds.push(s.id);
  }

  throw new SlotConfigError(
    'SLOT_NOT_FOUND',
    `Slot '${slotId}' not found in any pool JSON under ${currentPoolDir()}/`,
    {
      userAction:
        availableSlotIds.length > 0
          ? 'The fleet status may be stale. Run `farmslot fleet refresh`, then `farmslot fleet status` to list live slots. Diagnose with `farmslot doctor`.'
          : 'No slots are configured in any pool. Run `farmslot project add <pack>` to register a pool, then `farmslot fleet refresh`. Diagnose with `farmslot doctor`.',
      details: { availableSlotIds: availableSlotIds.slice(0, MAX_AVAILABLE_SLOT_IDS) },
    },
  );
}

/**
 * All slots a machine's pools declare, from the SAME pool directory every
 * other slot-config lookup uses (honors FARMSLOT_POOL_DIR). Fails closed: a
 * machine that just resolved a slot must have a pool file — its absence means
 * the callers are reading inconsistent state.
 */
export async function loadMachineSlots(machine: string): Promise<RawPoolSlot[]> {
  const entries = (await readMachinePoolFiles()).filter((entry) => entry.pool.machine === machine);
  if (entries.length === 0) throw missingMachinePool(machine);
  return entries.flatMap((entry) =>
    entry.pool.slots.map((slot) => normalizeSlotSharedResources(entry.pool, slot).slot),
  );
}

/** Read machine launch settings from the same pool source as slot dispatch. */
export async function loadMachinePool(machine: string): Promise<RawPoolJson> {
  return (await loadMachinePoolEntry(machine)).pool;
}

/** Source file for the machine configuration editor, using the same authority as launch settings. */
export async function loadMachinePoolFile(machine: string): Promise<string> {
  return path.join(currentPoolDir(), (await loadMachinePoolEntry(machine)).file);
}

async function loadMachinePoolEntry(machine: string): Promise<PoolFileEntry<RawPoolJson>> {
  const files = await readMachinePoolNames();
  const canonical = files.find((file) => file === machinePoolFileName(machine));
  if (canonical) {
    const pool = resolveMachinePoolEntry(await readMachinePoolFiles([canonical]), machine);
    if (pool) return pool;
  }
  const pool = resolveMachinePoolEntry(
    await readMachinePoolFiles(files.filter((file) => file !== canonical)),
    machine,
  );
  if (pool) return pool;
  throw missingMachinePool(machine);
}

function missingMachinePool(machine: string): SlotConfigError {
  return new SlotConfigError(
    'SLOT_NOT_FOUND',
    `No pool JSON declares machine '${machine}' under ${currentPoolDir()}/`,
    { userAction: 'Run `farmslot fleet refresh` and diagnose with `farmslot doctor`.' },
  );
}

async function readMachinePoolNames(): Promise<string[]> {
  try {
    return await readdir(currentPoolDir());
  } catch {
    throw new SlotConfigError(
      'POOL_DIR_NOT_FOUND',
      `Pool directory not found: ${currentPoolDir()}`,
      {
        userAction: 'No pools are configured. Diagnose with `farmslot doctor`.',
      },
    );
  }
}

async function readMachinePoolEntryFile(file: string): Promise<PoolFileEntry<RawPoolJson> | null> {
  let content: string;
  try {
    content = await readFile(path.join(currentPoolDir(), file), 'utf-8');
  } catch {
    // Skip unreadable pool files — matches resolveSlot / readPoolFiles tolerance.
    return null;
  }
  let pool: unknown;
  try {
    pool = JSON.parse(content);
  } catch {
    // Skip malformed JSON pool files — matches resolveSlot / readPoolFiles tolerance.
    return null;
  }
  if (!pool || typeof pool !== 'object' || Array.isArray(pool)) return null;
  return { file, pool: linkOnlyPool(pool) as RawPoolJson };
}

async function readMachinePoolFiles(files?: string[]): Promise<PoolFileEntry<RawPoolJson>[]> {
  const names = files ?? (await readMachinePoolNames());
  const entries: PoolFileEntry<RawPoolJson>[] = [];
  for (const file of names) {
    if (isIgnoredPoolFile(file)) continue;
    const entry = await readMachinePoolEntryFile(file);
    if (entry) entries.push(entry);
  }
  return entries;
}

// ─── resolveSlotByRepo ───
// Reverse-lookup a slot from a checkout directory (find-slot-by-cwd scripts).
// Prefers a slot on the local machine when several pools map the same path.

export async function resolveSlotByRepo(targetDir: string): Promise<ResolvedSlot> {
  const resolvedTarget = await realpath(path.resolve(targetDir)).catch((err) => {
    // Missing paths are the expected lookup miss; real IO failures must surface.
    if (
      (err as NodeJS.ErrnoException).code === 'ENOENT' ||
      (err as NodeJS.ErrnoException).code === 'ENOTDIR'
    ) {
      return null;
    }
    throw err;
  });
  if (!resolvedTarget) {
    throw new SlotConfigError('REPO_DIR_NOT_FOUND', `Directory does not exist: ${targetDir}`, {
      userAction: 'Pass an existing slot checkout directory, or resolve by id instead.',
    });
  }
  let found: Awaited<ReturnType<typeof findSlotByRepo<RawPoolJson>>>;
  try {
    found = await findSlotByRepo<RawPoolJson>(currentPoolDir(), resolvedTarget);
  } catch (err) {
    // The pool directory itself: a missing one is a configuration error.
    if ((err as NodeJS.ErrnoException).syscall !== 'scandir') throw err;
    throw new SlotConfigError(
      'POOL_DIR_NOT_FOUND',
      `Pool directory not found: ${currentPoolDir()}`,
      {
        userAction:
          'No pools are configured. Run `farmslot project add <pack>` to register one, then `farmslot fleet refresh`. Diagnose with `farmslot doctor`.',
      },
    );
  }
  if (found) {
    return {
      pool: found.pool,
      poolFile: found.poolFile,
      ...normalizeSlotSharedResources(found.pool, found.slot),
    };
  }
  throw new SlotConfigError(
    'SLOT_NOT_FOUND',
    `No slot found with repo '${resolvedTarget}' in ${currentPoolDir()}/`,
    {
      userAction:
        'Run from inside a registered slot checkout, or pass the slot id explicitly. List slots with `farmslot fleet status`.',
    },
  );
}
