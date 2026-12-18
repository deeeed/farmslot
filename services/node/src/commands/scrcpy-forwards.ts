// Owned `adb forward` lifecycle for scrcpy video tunnels (ADR-081 §3.3 steps 1, 2, 5).
// Every forward this node creates is recorded in `<nodeStateDir>/scrcpy-forwards.json`
// before it is used and removed after teardown; the startup sweep only removes recorded
// entries, so Metro (`adb reverse`), CDP and other forwards are never touched.

import { execFile } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

export interface ScrcpyForwardRecord {
  serial: string;
  scid: string;
  localPort: number;
  /** Owner node process. */
  pid: number;
  /** captureGen of the session that owns the forward. */
  generation: number;
  createdAt: string;
}

export interface AdbRunner {
  adb: string;
  env: NodeJS.ProcessEnv;
}

const ADB_TIMEOUT_MS = 15_000;
let stateFileOverride: string | undefined;
let mutation: Promise<unknown> = Promise.resolve();

/** Tests point the state file at a temp dir; undefined restores the node default. */
export function setScrcpyForwardsStateFileForTests(file?: string): void {
  stateFileOverride = file;
}

export function scrcpyForwardsStateFile(): string {
  if (stateFileOverride) return stateFileOverride;
  // nodeLink is a direct child of the node state dir in every farm layout.
  return path.join(path.dirname(currentFarmPaths('node').state.nodeLink), 'scrcpy-forwards.json');
}

export function runAdb(
  runner: AdbRunner,
  args: readonly string[],
  timeoutMs = ADB_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      runner.adb,
      [...args],
      { env: runner.env, timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr).trim() || error.message;
          reject(Object.assign(new Error(`adb ${args.join(' ')}: ${detail}`), { cause: error }));
          return;
        }
        resolve(String(stdout));
      },
    );
  });
}

/** Random 31-bit socket id, formatted the way scrcpy names `scrcpy_<scid>`. */
export function randomScid(): string {
  return randomInt(0, 0x8000_0000).toString(16).padStart(8, '0');
}

function isRecord(value: unknown): value is ScrcpyForwardRecord {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.serial === 'string' &&
    typeof entry.scid === 'string' &&
    typeof entry.localPort === 'number' &&
    typeof entry.pid === 'number' &&
    typeof entry.generation === 'number' &&
    typeof entry.createdAt === 'string'
  );
}

async function readRecords(file: string): Promise<ScrcpyForwardRecord[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    // No file yet means this node has never owned a forward.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const parsed: unknown = JSON.parse(text);
  const list = (parsed as { forwards?: unknown }).forwards;
  return Array.isArray(list) ? list.filter(isRecord) : [];
}

async function writeRecords(file: string, records: ScrcpyForwardRecord[]): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomScid()}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ forwards: records }, null, 2)}\n`);
  await rename(tmp, file);
}

/** Serialized read-modify-write so concurrent sessions never lose each other's entries. */
function mutateRecords(
  update: (records: ScrcpyForwardRecord[]) => ScrcpyForwardRecord[],
): Promise<void> {
  const file = scrcpyForwardsStateFile();
  const next = mutation.then(async () => writeRecords(file, update(await readRecords(file))));
  // The caller receives `next` (and its error); the queue only needs to know it settled.
  mutation = next.then(
    () => true,
    () => false,
  );
  return next;
}

const sameForward = (a: ScrcpyForwardRecord, b: ScrcpyForwardRecord): boolean =>
  a.serial === b.serial && a.localPort === b.localPort && a.scid === b.scid;

export function listScrcpyForwardRecords(): Promise<ScrcpyForwardRecord[]> {
  return mutation.then(() => readRecords(scrcpyForwardsStateFile()));
}

/**
 * `adb forward --no-rebind tcp:0 localabstract:scrcpy_<scid>`: adb allocates the port
 * and prints it, so there is no bind/close/reuse race. The record is written before
 * the caller connects.
 */
export async function createScrcpyForward(
  runner: AdbRunner,
  serial: string,
  generation: number,
): Promise<ScrcpyForwardRecord> {
  const scid = randomScid();
  const stdout = await runAdb(runner, [
    '-s',
    serial,
    'forward',
    '--no-rebind',
    'tcp:0',
    `localabstract:scrcpy_${scid}`,
  ]);
  const localPort = Number.parseInt(stdout.trim(), 10);
  if (!Number.isInteger(localPort) || localPort <= 0 || localPort > 65_535) {
    throw new Error(`adb forward returned no port for ${serial}: ${JSON.stringify(stdout)}`);
  }
  const record: ScrcpyForwardRecord = {
    serial,
    scid,
    localPort,
    pid: process.pid,
    generation,
    createdAt: new Date().toISOString(),
  };
  try {
    await mutateRecords((records) => [...records.filter((r) => !sameForward(r, record)), record]);
  } catch (error) {
    await runAdb(runner, ['-s', serial, 'forward', '--remove', `tcp:${localPort}`]);
    throw error;
  }
  return record;
}

/** Removes the forward, then its record. Throws (record kept) when adb cannot remove it. */
export async function removeScrcpyForward(
  runner: AdbRunner,
  record: ScrcpyForwardRecord,
): Promise<void> {
  const listed = await listedForwards(runner);
  if (listed.has(forwardKey(record))) {
    await runAdb(runner, ['-s', record.serial, 'forward', '--remove', `tcp:${record.localPort}`]);
  }
  await mutateRecords((records) => records.filter((r) => !sameForward(r, record)));
}

const forwardKey = (record: ScrcpyForwardRecord): string =>
  `${record.serial} tcp:${record.localPort} localabstract:scrcpy_${record.scid}`;

/** `adb forward --list` lines are `<serial> <local> <remote>` across every device. */
async function listedForwards(runner: AdbRunner): Promise<Set<string>> {
  const stdout = await runAdb(runner, ['forward', '--list']);
  return new Set(
    stdout
      .split('\n')
      .map((line) => line.trim().split(/\s+/).join(' '))
      .filter(Boolean),
  );
}

function isLiveForeignOwner(pid: number, activeScids: ReadonlySet<string>, scid: string): boolean {
  if (pid === process.pid) return activeScids.has(scid);
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH: the owner is gone, so the forward is stale. EPERM: alive under another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Removes recorded forwards whose owner is gone (or is this process but no longer
 * streaming). Entries owned by another live process are left alone. Never runs
 * `adb forward --remove-all`.
 */
export async function sweepRecordedScrcpyForwards(
  runner: AdbRunner,
  activeScids: ReadonlySet<string> = new Set(),
): Promise<{ removed: number; kept: number }> {
  const records = await listScrcpyForwardRecords();
  const stale = records.filter((r) => !isLiveForeignOwner(r.pid, activeScids, r.scid));
  if (stale.length === 0) return { removed: 0, kept: records.length };
  const listed = await listedForwards(runner);
  const dropped: ScrcpyForwardRecord[] = [];
  const failures: Error[] = [];
  for (const record of stale) {
    try {
      if (listed.has(forwardKey(record))) {
        await runAdb(runner, [
          '-s',
          record.serial,
          'forward',
          '--remove',
          `tcp:${record.localPort}`,
        ]);
      }
      dropped.push(record);
    } catch (error) {
      // Keep the record so the next sweep retries; report after the others are cleaned.
      failures.push(error instanceof Error ? error : new Error(String(error)));
    }
  }
  await mutateRecords((current) => current.filter((r) => !dropped.some((d) => sameForward(d, r))));
  if (failures.length > 0) {
    throw new AggregateError(failures, `scrcpy forward sweep left ${failures.length} entries`);
  }
  return { removed: dropped.length, kept: records.length - dropped.length };
}
