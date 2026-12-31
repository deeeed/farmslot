// onboarding/pack-archive.ts: read a pack from a .zip or .tar.gz. Entries are read into memory and
// validated together, then written by us; no library extracts to disk.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

import { extract } from 'tar-stream';
import { type Entry, fromBufferPromise } from 'yauzl';

import { isRecord } from '@farmslot/protocol';

import {
  ARCHIVE_LIMITS,
  type ArchiveEntry,
  ArchiveMeter,
  assertArchivePath,
  refuseArchive,
  validateArchiveEntries,
} from './pack-archive-rules.js';
import { AddError, PackOperationError } from './pack-error.js';
import type { StagedPack } from './pack-stage.js';
import type { Workspace } from './workspace.js';

export function isPackArchive(source: string): boolean {
  return /\.(?:zip|tar\.gz|tgz)$/i.test(source);
}

/** Drain one entry, counting before keeping: a bomb is refused at the limit, not after it. */
async function readEntry(
  name: string,
  stream: AsyncIterable<unknown>,
  meter: ArchiveMeter,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk as Uint8Array);
    total += bytes.length;
    meter.bytes(name, bytes.length, total);
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;
const UNIX = 3;

function zipEntryType(entry: Entry): { type: ArchiveEntry['type']; executable: boolean } {
  const mode = entry.versionMadeBy >>> 8 === UNIX ? entry.externalFileAttributes >>> 16 : 0;
  const kind = mode & S_IFMT;
  if (kind === S_IFLNK) return { type: 'symlink', executable: false };
  if (kind === S_IFDIR || entry.fileName.endsWith('/'))
    return { type: 'directory', executable: false };
  if (kind !== 0 && kind !== S_IFREG)
    refuseArchive(`${JSON.stringify(entry.fileName)} is a device or socket`);
  return { type: 'file', executable: (mode & 0o111) !== 0 };
}

async function readZip(bytes: Buffer, meter: ArchiveMeter): Promise<ArchiveEntry[]> {
  const entries: ArchiveEntry[] = [];
  const zip = await fromBufferPromise(bytes, { lazyEntries: true, strictFileNames: true });
  for await (const entry of zip.eachEntry()) {
    meter.entry();
    if (entry.isEncrypted()) refuseArchive('it is encrypted');
    const path = assertArchivePath(entry.fileName);
    const { type, executable } = zipEntryType(entry);
    if (type === 'directory') {
      entries.push({ path, type });
      continue;
    }
    const content = await readEntry(entry.fileName, await zip.openReadStreamPromise(entry), meter);
    entries.push(
      type === 'symlink'
        ? { path, type, target: content.toString('utf-8') }
        : { path, type, content, executable },
    );
  }
  return entries;
}

async function readTarGz(bytes: Buffer, meter: ArchiveMeter): Promise<ArchiveEntry[]> {
  const entries: ArchiveEntry[] = [];
  const tar = extract();
  // Headers and padding are not file bytes, so the raw stream has its own ceiling.
  const ceiling = ARCHIVE_LIMITS.expandedBytes + ARCHIVE_LIMITS.entries * 2_048;
  let raw = 0;
  const guard = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      raw += chunk.length;
      if (raw <= ceiling) return done(null, chunk);
      done(new PackOperationError('PACK_INVALID', 'archive refused: it expands too far'));
    },
  });
  const fed = pipeline(Readable.from([bytes]), createGunzip(), guard, tar);
  const read = async () => {
    for await (const entry of tar) {
      const { name, type, linkname, mode } = entry.header;
      meter.entry();
      const path = assertArchivePath(name);
      if (type === 'directory') entries.push({ path, type });
      else if (type === 'symlink') entries.push({ path, type, target: linkname ?? '' });
      else if (type === 'file')
        entries.push({
          path,
          type,
          content: await readEntry(name, entry, meter),
          executable: ((mode ?? 0) & 0o111) !== 0,
        });
      else
        refuseArchive(
          `${JSON.stringify(name)} is a ${String(type)}; only files, folders and symlinks are allowed`,
        );
      entry.resume();
    }
  };
  await Promise.all([fed, read()]);
  return entries;
}

/** Read and judge a whole archive. Writes nothing. */
export async function readPackArchive(
  file: string,
): Promise<{ entries: ArchiveEntry[]; sha256: string }> {
  // Size first: an oversized file is never read.
  const meter = new ArchiveMeter(statSync(file).size);
  const bytes = readFileSync(file);
  try {
    const zip = bytes.subarray(0, 2).toString('latin1') === 'PK';
    const all = await (zip ? readZip(bytes, meter) : readTarGz(bytes, meter));
    return {
      entries: validateArchiveEntries(all),
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  } catch (error) {
    if (error instanceof PackOperationError) throw error;
    return refuseArchive(error instanceof Error ? error.message : String(error));
  }
}

/** Write judged entries into the new directory `dir`: files first, links last. */
export function writePackEntries(entries: readonly ArchiveEntry[], dir: string): void {
  mkdirSync(dir, { recursive: true });
  for (const entry of entries) {
    const target = join(dir, entry.path);
    mkdirSync(entry.type === 'directory' ? target : dirname(target), { recursive: true });
    // Only the executable bit survives; every other mode bit is ours.
    if (entry.type === 'file')
      writeFileSync(target, entry.content, { flag: 'wx', mode: entry.executable ? 0o755 : 0o644 });
  }
  for (const entry of entries)
    if (entry.type === 'symlink') symlinkSync(entry.target, join(dir, entry.path));
}

/** Read an archive into staging. Its checkout is named after the pack, not the file. */
export async function stagePackArchive(
  file: string,
  ws: Workspace,
  staging: string,
): Promise<StagedPack> {
  if (!existsSync(file)) throw new AddError(`archive not found: ${file}`);
  const { entries, sha256 } = await readPackArchive(file);
  const dir = join(staging, 'pack');
  writePackEntries(entries, dir);
  const manifest = entries.find((entry) => entry.path === 'pack.json');
  let name: unknown;
  try {
    const parsed: unknown =
      manifest?.type === 'file' ? JSON.parse(manifest.content.toString('utf-8')) : undefined;
    name = isRecord(parsed) ? parsed.name : undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    refuseArchive(`pack.json is not valid JSON: ${error.message}`);
  }
  if (typeof name !== 'string' || !/^[a-z][a-z0-9-]*$/.test(name))
    return refuseArchive('pack.json has no lowercase kebab-case name');
  const checkout = join(ws.root, 'packs', name);
  if (existsSync(join(checkout, '.git')))
    throw new PackOperationError(
      'NAME_TAKEN',
      `${checkout} is a Git clone; pack '${name}' cannot also come from an archive`,
    );
  return {
    source: checkout,
    dir,
    checkout,
    origin: {
      kind: 'archive',
      archiveSha256: sha256,
      installedAt: new Date().toISOString(),
      autoCheckUpdates: false,
    },
  };
}
