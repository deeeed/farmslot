// onboarding/pack-archive-rules.ts: what a pack archive may contain. Pure: every entry is judged
// before anything is written.
import { posix } from 'node:path';

import { PackOperationError } from './pack-error.js';

const MIB = 1024 * 1024;
export const ARCHIVE_LIMITS = {
  compressedBytes: 10 * MIB,
  expandedBytes: 50 * MIB,
  fileBytes: 10 * MIB,
  entries: 5_000,
  expansionRatio: 100,
  pathBytes: 240,
  pathDepth: 16,
} as const;

export type ArchiveEntry =
  | { path: string; type: 'directory' }
  | { path: string; type: 'file'; content: Buffer; executable: boolean }
  | { path: string; type: 'symlink'; target: string };

export function refuseArchive(reason: string): never {
  throw new PackOperationError('PACK_INVALID', `archive refused: ${reason}`);
}

const show = (name: string) => JSON.stringify(name.slice(0, 120));

/** Validate one entry name and return it without a trailing slash. */
export function assertArchivePath(name: string): string {
  const path = name.replace(/\/+$/, '').replace(/^(?:\.\/)+/, '');
  const parts = path.split('/');
  if (/[\x00-\x1f\x7f\\]/.test(name))
    refuseArchive(`${show(name)} has a backslash or control character`);
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name))
    refuseArchive(`${show(name)} is an absolute path`);
  if (parts.some((part) => part === '..')) refuseArchive(`${show(name)} leaves the pack`);
  if (parts.some((part) => part === '' || part === '.') && path !== '.' && path !== '')
    refuseArchive(`${show(name)} is not a plain path`);
  // File systems that ignore case, trailing dots or spaces open these as `.git` too.
  if (parts.some((part) => /^(?:\.git|git~1)[ .]*$/i.test(part)))
    refuseArchive(`${show(name)} contains a .git component`);
  if (Buffer.byteLength(path) > ARCHIVE_LIMITS.pathBytes)
    refuseArchive(`a path is longer than ${ARCHIVE_LIMITS.pathBytes} bytes: ${show(name)}`);
  if (parts.length > ARCHIVE_LIMITS.pathDepth)
    refuseArchive(`a path is deeper than ${ARCHIVE_LIMITS.pathDepth} levels: ${show(name)}`);
  return path === '.' ? '' : path;
}

/** Counts what an archive expands to while it is read, so a bomb stops early. */
export class ArchiveMeter {
  private entries = 0;
  private expanded = 0;
  constructor(private readonly compressedBytes: number) {
    if (compressedBytes > ARCHIVE_LIMITS.compressedBytes)
      refuseArchive(`it is larger than ${ARCHIVE_LIMITS.compressedBytes / MIB} MiB`);
  }
  entry(): void {
    if (++this.entries > ARCHIVE_LIMITS.entries)
      refuseArchive(`it has more than ${ARCHIVE_LIMITS.entries} entries`);
  }
  bytes(name: string, chunk: number, fileTotal: number): void {
    this.expanded += chunk;
    if (fileTotal > ARCHIVE_LIMITS.fileBytes)
      refuseArchive(`${show(name)} is larger than ${ARCHIVE_LIMITS.fileBytes / MIB} MiB`);
    if (this.expanded > ARCHIVE_LIMITS.expandedBytes)
      refuseArchive(`it expands to more than ${ARCHIVE_LIMITS.expandedBytes / MIB} MiB`);
    if (this.expanded > this.compressedBytes * ARCHIVE_LIMITS.expansionRatio)
      refuseArchive(`it expands more than ${ARCHIVE_LIMITS.expansionRatio} times`);
  }
}

const fold = (path: string) => path.normalize('NFC').toLowerCase();

/** The pack root inside the archive: the top level, or the one folder everything sits in. */
function stripRoot(entries: ArchiveEntry[]): ArchiveEntry[] {
  if (entries.some(({ path, type }) => path === 'pack.json' && type === 'file')) return entries;
  const tops = new Set(entries.map(({ path }) => path.split('/')[0]));
  const [top] = tops;
  if (
    tops.size !== 1 ||
    !entries.some(({ path, type }) => path === `${top}/pack.json` && type === 'file')
  )
    throw new PackOperationError(
      'PACK_INVALID',
      'archive has no pack.json at its root or inside a single top-level folder',
    );
  return entries
    .filter(({ path }) => path !== top)
    .map((entry) => ({ ...entry, path: entry.path.slice(top.length + 1) }));
}

/** Judge the entries together and return them relative to the pack root. */
export function validateArchiveEntries(all: ArchiveEntry[]): ArchiveEntry[] {
  const entries = stripRoot(all.filter(({ path }) => path !== ''));
  const names = new Map<string, ArchiveEntry>();
  for (const entry of entries) {
    const key = fold(entry.path);
    const twin = names.get(key);
    if (twin) {
      if (twin.path === entry.path && twin.type === 'directory' && entry.type === 'directory')
        continue;
      refuseArchive(
        `${show(twin.path)} and ${show(entry.path)} name the same file on some systems`,
      );
    }
    names.set(key, entry);
  }
  // `Dir/a` and `dir/b` need one directory under two names, even with no directory entries.
  const spelled = new Map<string, string>();
  for (const { path } of entries) {
    const parts = path.split('/');
    for (let depth = 1; depth <= parts.length; depth++) {
      const parent = parts.slice(0, depth).join('/');
      const known = spelled.get(fold(parent)) ?? parent;
      if (known !== parent) refuseArchive(`${show(known)} and ${show(parent)} differ only by case`);
      spelled.set(fold(parent), parent);
      const at = names.get(fold(parent));
      if (depth < parts.length && at && at.type !== 'directory')
        refuseArchive(`${show(path)} is inside ${show(parent)}, which is not a directory`);
    }
  }
  for (const entry of entries) if (entry.type === 'symlink') assertContainedLink(entry, names);
  return entries;
}

/** A link stays inside the pack, and does not pass through another link on the way. */
function assertContainedLink(
  { path, target }: { path: string; target: string },
  names: ReadonlyMap<string, ArchiveEntry>,
): void {
  const refuse = () =>
    refuseArchive(`link ${show(path)} points outside the pack or through another link`);
  if (
    !target ||
    target.startsWith('/') ||
    /[\x00-\x1f\x7f\\]/.test(target) ||
    /^[A-Za-z]:/.test(target)
  )
    refuse();
  let at = posix.dirname(path);
  for (const part of target.split('/')) {
    if (part === '' || part === '.') continue;
    // `at` is a directory to step out of or into: a link here would resolve somewhere else.
    if (names.get(fold(at))?.type === 'symlink') refuse();
    at = posix.join(at, part);
    if (at === '..' || at.startsWith('../')) refuse();
  }
  if (at.split('/').some((part) => /^\.git$/i.test(part))) refuse();
}
