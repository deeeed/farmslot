// onboarding/pack-archive-write.ts: write a pack archive whose bytes depend only on its content.
import { crc32, deflateRawSync, gzipSync } from 'node:zlib';

import { pack as tarPack } from 'tar-stream';

import type { ArchiveEntry } from './pack-archive-rules.js';

export type ArchiveFormat = 'zip' | 'tar.gz';

const byPath = (a: ArchiveEntry, b: ArchiveEntry) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
const modeOf = (entry: ArchiveEntry) =>
  entry.type === 'symlink' ? 0o777 : entry.type === 'file' && !entry.executable ? 0o644 : 0o755;

async function tarGz(entries: readonly ArchiveEntry[]): Promise<Buffer> {
  const tar = tarPack();
  const common = { mtime: new Date(0), uid: 0, gid: 0, uname: '', gname: '' };
  for (const entry of entries) {
    const header = { ...common, name: entry.path, mode: modeOf(entry), type: entry.type };
    if (entry.type === 'file') tar.entry(header, entry.content);
    else tar.entry(entry.type === 'symlink' ? { ...header, linkname: entry.target } : header);
  }
  tar.finalize();
  const chunks: Buffer[] = [];
  for await (const chunk of tar) chunks.push(Buffer.from(chunk as Uint8Array));
  const bytes = gzipSync(Buffer.concat(chunks), { level: 9 });
  bytes[9] = 255; // The gzip OS byte: "unknown", so macOS and Linux write the same file.
  return bytes;
}

/** 1980-01-01 00:00, the earliest time a zip can hold. */
const DOS_TIME = 0;
const DOS_DATE = 0x21;
const UTF8_NAMES = 0x0800;
const MADE_BY_UNIX = (3 << 8) | 20;

function zip(entries: readonly ArchiveEntry[]): Buffer {
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.type === 'directory' ? `${entry.path}/` : entry.path);
    const content =
      entry.type === 'file'
        ? entry.content
        : Buffer.from(entry.type === 'symlink' ? entry.target : '');
    const data = deflateRawSync(content, { level: 9 });
    const kind =
      entry.type === 'symlink' ? 0o120000 : entry.type === 'directory' ? 0o040000 : 0o100000;
    // Shared by both headers: version, flags, method, time, date, crc, sizes, name and extra length.
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt16LE(UTF8_NAMES, 2);
    shared.writeUInt16LE(8, 4);
    shared.writeUInt16LE(DOS_TIME, 6);
    shared.writeUInt16LE(DOS_DATE, 8);
    shared.writeUInt32LE(crc32(content), 10);
    shared.writeUInt32LE(data.length, 14);
    shared.writeUInt32LE(content.length, 18);
    shared.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), shared, name, data]);
    const madeBy = Buffer.alloc(2);
    madeBy.writeUInt16LE(MADE_BY_UNIX, 0);
    // Comment length, disk, internal attributes, external attributes, local header offset.
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(((kind | modeOf(entry)) << 16) >>> 0, 6);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.from('PK\x01\x02', 'latin1'), madeBy, shared, tail, name);
    locals.push(local);
    offset += local.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(entries.length, 4);
  end.writeUInt16LE(entries.length, 6);
  end.writeUInt32LE(central.length, 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...locals, central, Buffer.from('PK\x05\x06', 'latin1'), end]);
}

/** Entries sorted, times fixed: the same farm always exports the same SHA-256. */
export async function writePackArchive(
  entries: readonly ArchiveEntry[],
  format: ArchiveFormat,
): Promise<Buffer> {
  const sorted = [...entries].sort(byPath);
  return format === 'zip' ? zip(sorted) : tarGz(sorted);
}
