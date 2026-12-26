import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { isRecord } from '@farmslot/protocol';

const within = (root: string, file: string): boolean =>
  file === root || file.startsWith(`${root}${path.sep}`);

/** What one walk of a source tree found; paths are relative to its root. */
interface SourceTree {
  /** Changes with any entry's path, type, mode, size, times, inode or link target, or exclusion. */
  fingerprint: string;
  /** Entries the retained copy leaves out. */
  excluded: string[];
  /** Links the retained copy must hold with another target text. */
  relinked: Array<{ link: string; target: string }>;
  /** Directories the owner cannot fully access. */
  restricted: string[];
}

/** Undefined when the tree needs the filtered copy: only that one reports what is unsupported. */
function readSourceTree(
  source: string,
  isExcluded: (file: string) => boolean,
): SourceTree | undefined {
  if (isExcluded(source)) return undefined;
  const hash = createHash('sha256');
  const tree = { excluded: [], relinked: [], restricted: [] } as Omit<SourceTree, 'fingerprint'>;
  const links: string[] = [];
  const walk = (relative: string): boolean => {
    const stat = fs.lstatSync(path.join(source, relative), { bigint: true });
    hash.update(
      `${relative}\0${stat.mode}\0${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}\0${stat.dev}\0${stat.ino}\0`,
    );
    if (stat.isSymbolicLink()) links.push(relative);
    else if (stat.isDirectory()) {
      if ((stat.mode & 0o700n) !== 0o700n) tree.restricted.push(relative);
      for (const name of fs.readdirSync(path.join(source, relative)).sort()) {
        const child = path.join(relative, name);
        if (isExcluded(path.join(source, child))) {
          tree.excluded.push(child);
          hash.update(`x\0${child}\0`);
        } else if (!walk(child)) return false;
      }
    } else if (!stat.isFile()) return false;
    return true;
  };
  if (!walk('')) return undefined;
  for (const link of links) {
    const file = path.join(source, link);
    if (!fs.existsSync(file)) return undefined;
    const resolved = fs.realpathSync(file);
    if (!within(source, resolved)) return undefined;
    const inside = path.relative(source, resolved);
    if (tree.excluded.some((entry) => within(entry, inside))) return undefined;
    const target = path.relative(path.dirname(file), resolved) || '.';
    hash.update(`${link}\0${target}\0`);
    if (fs.readlinkSync(file) !== target) tree.relinked.push({ link, target });
  }
  return { ...tree, fingerprint: hash.digest('hex') };
}

const CLONE_SCRIPT = `ObjC.import('Foundation');
function run(argv) {
  ObjC.bindFunction('clonefile', ['int', ['char *', 'char *', 'int']]);
  return $.clonefile(argv[0], argv[1], 1); // CLONE_NOFOLLOW
}`;

/**
 * Clone a directory in one copy-on-write step: 0.5 s for an installed CLI's 27,000 files, where
 * cloning them one by one (`cp -c`) takes 4 s. Node has no call for it, so macOS's own script host
 * makes it. False when nothing was cloned: another platform or volume, or no clone support.
 */
function cloneDirectory(source: string, destination: string): boolean {
  if (process.platform !== 'darwin') return false;
  if (fs.statSync(source).dev !== fs.statSync(path.dirname(destination)).dev) return false;
  try {
    const status = execFileSync(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', CLONE_SCRIPT, source, destination],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000 },
    );
    return status.trim() === '0';
  } catch {
    // The clone only saves time: the caller makes the filtered copy, which reports real failures.
    return false;
  }
}

interface DigestMemo {
  source: string;
  fingerprint: string;
  sha256: string;
}

function readMemo(file: string): DigestMemo | undefined {
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    // A missing or torn memo only costs hashing the copy again.
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT')
      return undefined;
    throw error;
  }
  return isRecord(value) &&
    typeof value.source === 'string' &&
    typeof value.fingerprint === 'string' &&
    typeof value.sha256 === 'string'
    ? { source: value.source, fingerprint: value.fingerprint, sha256: value.sha256 }
    : undefined;
}

function writeMemo(file: string, memo: DigestMemo): void {
  const staged = `${file}.${randomUUID()}`;
  fs.writeFileSync(staged, JSON.stringify(memo), { mode: 0o600, flag: 'wx' });
  fs.renameSync(staged, file);
}

/**
 * Clone `source` to `copy` as the filtered copy would leave it, and return its digest. `memoFile`
 * keeps the digest of the last source cloned: while that tree's metadata is unchanged its files are
 * not read again. A wrong digest could never pass for a right one, since every use of a pin hashes
 * its content against the receipt. Undefined, with no `copy` left, when the tree cannot be cloned.
 */
export function cloneInputTree(
  source: string,
  copy: string,
  isExcluded: (file: string) => boolean,
  digest: (root: string) => string,
  memoFile: string,
): string | undefined {
  const tree = readSourceTree(source, isExcluded);
  if (!tree || !cloneDirectory(source, copy)) {
    fs.rmSync(copy, { recursive: true, force: true });
    return undefined;
  }
  // Parents first: an excluded entry or a link can sit in a directory the owner cannot write.
  for (const directory of tree.restricted) {
    const file = path.join(copy, directory);
    fs.chmodSync(file, fs.lstatSync(file).mode | 0o700);
  }
  for (const entry of tree.excluded)
    fs.rmSync(path.join(copy, entry), { recursive: true, force: true });
  for (const { link, target } of tree.relinked) {
    fs.unlinkSync(path.join(copy, link));
    fs.symlinkSync(target, path.join(copy, link));
  }
  // A source changed while it was read or cloned: the copy may hold either version, so hash it.
  const settled = readSourceTree(source, isExcluded)?.fingerprint === tree.fingerprint;
  const memo = settled ? readMemo(memoFile) : undefined;
  if (memo?.source === source && memo.fingerprint === tree.fingerprint) return memo.sha256;
  const sha256 = digest(copy);
  if (settled) writeMemo(memoFile, { source, fingerprint: tree.fingerprint, sha256 });
  return sha256;
}
