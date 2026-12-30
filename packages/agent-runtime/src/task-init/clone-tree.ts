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
  links: string[];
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
  try {
    return walkSourceTree(source, isExcluded);
  } catch {
    // An installer can remove a file mid-walk. The filtered copy reads the tree afresh and
    // reports whatever still fails.
    return undefined;
  }
}

function walkSourceTree(
  source: string,
  isExcluded: (file: string) => boolean,
): SourceTree | undefined {
  if (isExcluded(source)) return undefined;
  const hash = createHash('sha256');
  const tree: Omit<SourceTree, 'fingerprint'> = {
    excluded: [],
    links: [],
    relinked: [],
    restricted: [],
  };
  const walk = (relative: string): boolean => {
    const stat = fs.lstatSync(path.join(source, relative), { bigint: true });
    hash.update(
      `${relative}\0${stat.mode}\0${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}\0${stat.dev}\0${stat.ino}\0`,
    );
    if (stat.isSymbolicLink()) tree.links.push(relative);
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
  for (const link of tree.links) {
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
 * makes it. False when nothing was cloned, as on a volume without clone support.
 */
function cloneDirectory(source: string, destination: string): boolean {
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

/** Covers every field, so a damaged memo cannot name another digest. */
const memoSeal = (source: string, fingerprint: string, sha256: string): string =>
  createHash('sha256').update([source, fingerprint, sha256].join('\0')).digest('hex');

/** The digest remembered for exactly this source state. */
function readMemo(file: string, source: string, fingerprint: string): string | undefined {
  let memo: unknown;
  try {
    memo = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    // A missing or torn memo only costs hashing the copy again.
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT')
      return undefined;
    throw error;
  }
  if (!isRecord(memo) || typeof memo.sha256 !== 'string') return undefined;
  return memo.seal === memoSeal(source, fingerprint, memo.sha256) ? memo.sha256 : undefined;
}

function writeMemo(file: string, source: string, fingerprint: string, sha256: string): void {
  const staged = `${file}.${randomUUID()}`;
  const memo = JSON.stringify({ sha256, seal: memoSeal(source, fingerprint, sha256) });
  try {
    fs.writeFileSync(staged, memo, { mode: 0o600, flag: 'wx' });
    fs.renameSync(staged, file);
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

/**
 * Clone `source` to `copy` as the filtered copy would leave it, and return its digest. `memoFile`
 * keeps the digest of the last source cloned: while that tree's metadata is unchanged its files are
 * not read again. A wrong digest could never pass for a right one, since every use of a pin hashes
 * its content against the receipt. Undefined when the tree cannot be cloned or changed meanwhile:
 * the caller discards whatever is at `copy` and makes the filtered copy.
 */
export async function cloneInputTree(
  source: string,
  copy: string,
  isExcluded: (file: string) => boolean,
  digest: (root: string) => Promise<string>,
  memoFile: string,
): Promise<string | undefined> {
  if (process.platform !== 'darwin') return undefined;
  if (fs.statSync(source).dev !== fs.statSync(path.dirname(copy)).dev) return undefined;
  const tree = readSourceTree(source, isExcluded);
  if (!tree || !cloneDirectory(source, copy)) return undefined;
  // A source changed while it was read or cloned: these lists may not describe the copy, which
  // could hold a new file that is never retained.
  if (readSourceTree(source, isExcluded)?.fingerprint !== tree.fingerprint) return undefined;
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
  // On a volume that ignores case, a link can name an excluded file in another case.
  if (!tree.links.every((link) => fs.existsSync(path.join(copy, link)))) return undefined;
  const known = readMemo(memoFile, source, tree.fingerprint);
  if (known) return known;
  const sha256 = await digest(copy);
  writeMemo(memoFile, source, tree.fingerprint, sha256);
  return sha256;
}
