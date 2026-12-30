// Applies a remote slot's fixtures over its node link. scripts/sync-fixtures.sh is the local
// slots' counterpart: same plan, same installer, same sync record.
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import { type ExecResult, isValidDomainName, NODE_LINK_LIMITS } from '@farmslot/protocol';
import {
  buildFixtureSelectionVars,
  fixtureSyncPaths,
  type FixtureSyncRecord,
  isFixtureSyncHolderAlive,
  readFixtureSyncRecordFile,
  type StagedFixture,
  stageFixtures,
} from '@farmslot/slot-config';

import { farmslotRoot, loadProjectVars, type SlotVars } from '../../core/index.js';
import { execThroughNodeLink, writeFilesThroughNodeLink } from '../../fleet/node-link-process.js';
import { NodeExecUnconfirmedError } from '../../fleet/node-transport-errors.js';
import { processStart, runFixturePacker } from '../../host-services/fixture-pack.js';

/** Base64 of this many full parts, with their envelope, stays below the node's 1 MiB frame. */
const PARTS_PER_REQUEST = 10;
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const PRIVATE_FILE = 0o600;

export interface PushFixturesOptions {
  slotId: string;
  timeoutMs: number;
  signal?: AbortSignal;
  flowType?: string;
  selectedApp?: string;
  domain?: string;
  nodeSupportDir?: string;
  env?: Record<string, string>;
}

async function replaceFile(target: string, write: (staged: string) => Promise<void>) {
  const staged = `${target}.stage-${process.pid}-${randomUUID()}`;
  try {
    await write(staged);
    await rename(staged, target);
  } finally {
    await rm(staged, { force: true });
  }
}

const syncing = new Set<string>();

/**
 * One sync per slot at a time. Slot check and reopen read the lock to tell a running sync from an
 * interrupted one.
 */
async function withFixtureSyncLock<T>(slotId: string, sync: () => Promise<T>): Promise<T> {
  const { dir, lock } = fixtureSyncPaths(slotId);
  if (syncing.has(lock) || (await isFixtureSyncHolderAlive(lock)) || syncing.has(lock))
    throw new Error(
      `Another fixture sync for slot ${slotId} is running. Next: rerun after it finishes.`,
    );
  syncing.add(lock);
  try {
    await mkdir(dir, { recursive: true });
    const holder = `${process.pid}|${await processStart()}`;
    await replaceFile(lock, (staged) => symlink(holder, staged));
    try {
      return await sync();
    } finally {
      await rm(lock, { force: true });
    }
  } finally {
    syncing.delete(lock);
  }
}

async function packFixtures(
  installer: string,
  stage: string,
  entries: readonly StagedFixture[],
  signal: AbortSignal,
): Promise<Buffer> {
  const manifest = path.join(stage, 'manifest');
  await writeFile(
    manifest,
    entries
      .map(
        ({ dst, staged, kind, mode }) =>
          `${dst}\t${staged}${kind === 'directory' ? '\tdirectory' : ''}${
            mode === undefined ? '' : `\t${mode.toString(8)}`
          }\n`,
      )
      .join(''),
  );
  return gzipSync(
    await runFixturePacker(installer, manifest, { maxBuffer: MAX_ARCHIVE_BYTES, signal }),
  );
}

function* partBatches(archive: Buffer, directory: string) {
  const parts = Math.ceil(archive.length / NODE_LINK_LIMITS.chunkBytes);
  for (let first = 0; first < parts; first += PARTS_PER_REQUEST) {
    const count = Math.min(PARTS_PER_REQUEST, parts - first);
    yield Array.from({ length: count }, (_, offset) => {
      const start = (first + offset) * NODE_LINK_LIMITS.chunkBytes;
      return {
        path: `${directory}/${String(first + offset).padStart(6, '0')}`,
        content: archive.subarray(start, start + NODE_LINK_LIMITS.chunkBytes).toString('base64'),
        mode: PRIVATE_FILE,
      };
    });
  }
}

/**
 * Renders the fixtures here, sends them as one archive in `file.write-files` parts, and installs
 * them with one command on the node. Nothing in the checkout changes until every byte is there.
 */
export async function pushFixtures(
  vars: SlotVars,
  options: PushFixturesOptions,
): Promise<ExecResult> {
  if (vars.slotMode === 'disabled')
    return { exitCode: 0, stdout: `Slot ${options.slotId} is disabled — skipping.`, stderr: '' };
  const env = { ...process.env, ...options.env };
  const domain = options.domain || env.DOMAIN || undefined;
  if (domain && !isValidDomainName(domain)) throw new Error(`Invalid fixture domain '${domain}'.`);
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const lines: string[] = [
    `=== Applying fixtures to slot ${options.slotId} over its node link ===`,
  ];
  const stage = await mkdtemp(path.join(os.tmpdir(), 'farmslot-fixtures-'));
  try {
    return await withFixtureSyncLock(options.slotId, async () => {
      signal.throwIfAborted();
      const projectVars = await loadProjectVars(vars.projectName);
      const { entries, logs, directories } = await stageFixtures({
        ...{ slotVars: vars, projectVars, domain, stage },
        nodeSupportDir: options.nodeSupportDir,
        selectionVars: buildFixtureSelectionVars({
          ...{ env, domain, slotMode: vars.slotMode },
          flowType: options.flowType,
          app: options.selectedApp,
        }),
      });
      signal.throwIfAborted();
      lines.push(...logs.map(({ level, message }) => `  [${level}] ${message}`));
      // Names sort in the order syncs start: the installer lets no older one follow a newer one.
      const generation = `${String(Date.now()).padStart(15, '0')}-${randomUUID()}`;
      // An installer of an earlier sync may still run; only another installer can shut it out.
      const { kind: previous } = await readFixtureSyncRecordFile(options.slotId);
      const settled = previous === 'applied' || previous === 'missing';
      const record = (state: FixtureSyncRecord['state']) => {
        const { nodeSupportDir } = options;
        const value: FixtureSyncRecord = {
          ...{ state, domain: domain ?? null, generation },
          ...(nodeSupportDir ? { nodeSupportDir } : {}),
        };
        return replaceFile(fixtureSyncPaths(options.slotId).record, (staged) =>
          writeFile(staged, `${JSON.stringify(value)}\n`),
        );
      };
      let installed: ExecResult = { exitCode: 0, stdout: '', stderr: '' };
      if (entries.length === 0 && settled) {
        await record('applying');
        signal.throwIfAborted();
      } else {
        const installer = path.join(farmslotRoot(), 'scripts/lib/fixture-install.py');
        const archive = await packFixtures(installer, stage, entries, signal);
        const parts = `${projectVars.runtimeDir || '.agent'}/fixture-sync/${generation}`;
        for (const files of partBatches(archive, parts))
          await writeFilesThroughNodeLink(vars, files, { signal, timeout: options.timeoutMs });
        const { remoteRepo: repo, machine } = vars;
        const argv = ['python3', '-I', '-c', await readFile(installer, 'utf8'), 'install', repo];
        await record('applying');
        installed = await execThroughNodeLink(
          vars,
          [...argv, String(entries.length), machine, `${repo}/${parts}`],
          { cwd: repo, signal, timeout: options.timeoutMs },
          'login',
        );
      }
      if (installed.exitCode === 0) {
        await record('applied');
        lines.push(...directories.map((dst) => `  [OK] ${dst}/ (directory)`));
      }
      return { ...installed, stdout: `${lines.join('\n')}\n${installed.stdout}` };
    });
  } catch (error) {
    // A cancelled or overdue sync ends the way the local script's process does, unless the node
    // never confirmed that the installer stopped: that stays an unconfirmed command.
    if (!signal.aborted || error instanceof NodeExecUnconfirmedError) throw error;
    const [exitCode, cause] = options.signal?.aborted ? [130, 'cancelled'] : [124, 'timed out'];
    const detail = error instanceof Error ? error.message : String(error);
    return { exitCode, stdout: lines.join('\n'), stderr: `Fixture push ${cause}: ${detail}` };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
