import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, lstatSync, type Stats } from 'node:fs';
import {
  chmod,
  copyFile,
  link,
  mkdir,
  open,
  readdir,
  readlink,
  rename,
  rm,
  statfs,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export {
  type FileIdentity,
  type Inventory,
  inventory,
} from '@farmslot/protocol/node/tree-fingerprint';
import { type Inventory, inventory } from '@farmslot/protocol/node/tree-fingerprint';

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}
/**
 * Nothing exists below a plain file either, such as .DS_Store or .metadata_never_index. Synchronous
 * because a large migration makes several lookups per step, mostly of paths that do not exist, and
 * the promise API builds an error for each of those.
 */
export async function info(file: string): Promise<Stats | undefined> {
  try {
    return lstatSync(file, { throwIfNoEntry: false });
  } catch (error) {
    if (hasCode(error, 'ENOTDIR')) return undefined;
    throw error;
  }
}
export function within(root: string, file: string): boolean {
  return file === root || file.startsWith(root + path.sep);
}
/** `file` and every directory above it. */
export function* ancestors(file: string): Generator<string> {
  for (let current = file; ; current = path.dirname(current)) {
    yield current;
    if (path.dirname(current) === current) return;
  }
}
/** Sorted child paths, or none when `root` is absent, redirected or not a directory. */
export async function children(root: string): Promise<string[]> {
  return (await info(root))?.isDirectory()
    ? (await readdir(root)).sort().map((name) => path.join(root, name))
    : [];
}
export async function assertIdentity(
  file: string,
  expected: Inventory,
  subset = false,
): Promise<void> {
  const actual = await inventory(file);
  if (
    subset
      ? !Object.entries(actual).every(([key, value]) => isDeepStrictEqual(value, expected[key]))
      : !isDeepStrictEqual(actual, expected)
  )
    throw new Error(`Migration bytes changed: ${file}`);
}
/** A caller checking many paths at once passes `verified`, so shared parents are read once. */
export async function assertUnredirected(file: string, verified?: Set<string>): Promise<void> {
  for (const current of ancestors(path.resolve(file))) {
    if (verified?.has(current)) return;
    if ((await info(current))?.isSymbolicLink())
      throw new Error(`Migration path is redirected by symlink: ${current}`);
    verified?.add(current);
  }
}
export async function existingParent(file: string): Promise<string> {
  let current = file;
  while (!(await info(current))) current = path.dirname(current);
  return current;
}
/** Refuse a move through a symlink, or below a file, before anything has changed. */
export async function assertMovable(source: string, target: string): Promise<void> {
  const link = (await info(source))?.isSymbolicLink();
  await assertUnredirected(link ? path.dirname(source) : source);
  await assertUnredirected(target);
  const parent = await existingParent(path.dirname(target));
  if (!(await info(parent))?.isDirectory())
    throw new Error(`Migration target parent is not a directory: ${parent}`);
}
export async function availableBytes(file: string): Promise<number> {
  const value = await statfs(await existingParent(file));
  return value.bavail * value.bsize;
}
/** Size and SHA-256 of a file's bytes, kept in place of the bytes themselves. */
export interface ContentIdentity {
  bytes: number;
  digest: string;
}
type Chunks = AsyncIterable<Buffer>;

export async function contentIdentity(chunks: Chunks): Promise<ContentIdentity> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of chunks) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, digest: hash.digest('hex') };
}
export function fileIdentity(file: string): Promise<ContentIdentity> {
  return contentIdentity(createReadStream(file));
}
/** Pass chunks through, then fail the consumer unless they were exactly the expected bytes. */
export async function* verified(
  chunks: Chunks,
  expected: ContentIdentity,
  label: string,
): AsyncGenerator<Buffer> {
  const hash = createHash('sha256');
  for await (const chunk of chunks) {
    hash.update(chunk);
    yield chunk;
  }
  if (hash.digest('hex') !== expected.digest)
    throw new Error(`Migration content differs from its journal: ${label}`);
}
const NEWLINE = 0x0a;
/** Every newline-separated segment as bytes, including the final one, which may be empty. */
export async function* fileLines(file: string): AsyncGenerator<Buffer> {
  let pending: Buffer[] = [];
  for await (const chunk of createReadStream(file, { highWaterMark: 1 << 20 })) {
    let start = 0;
    for (let end; (end = chunk.indexOf(NEWLINE, start)) >= 0; start = end + 1) {
      const segment = chunk.subarray(start, end);
      yield pending.length ? Buffer.concat([...pending, segment]) : segment;
      pending = [];
    }
    if (start < chunk.length) pending.push(chunk.subarray(start));
  }
  yield Buffer.concat(pending);
}
/**
 * Replace a file after its new bytes are durable. A failed producer leaves the old file. A caller
 * writing inside a migrated tree names the temporary file, so it can clear one a crash left.
 */
export async function atomicFile(
  file: string,
  body: string | Chunks,
  mode = 0o600,
  temporary = `${file}.migrate-${randomUUID()}.tmp`,
): Promise<void> {
  const handle = await open(temporary, 'wx', mode);
  try {
    try {
      await writeFile(handle, body);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  await syncDirectory(path.dirname(file));
}
/** Create a file with its full content, or return false when another process already has it. */
export async function createExclusive(file: string, body: string, id: string): Promise<boolean> {
  const temporary = `${file}.${id}.tmp`;
  await rm(temporary, { force: true });
  await atomicFile(temporary, body);
  try {
    await link(temporary, file);
    return true;
  } catch (error) {
    if (hasCode(error, 'EEXIST')) return false;
    throw error;
  } finally {
    await rm(temporary, { force: true });
    await syncDirectory(path.dirname(file));
  }
}
/** Create missing directories durably: data moved into them must survive a power failure. */
export async function createDirectory(directory: string, mode?: number): Promise<void> {
  if (await info(directory)) return;
  await createDirectory(path.dirname(directory));
  // Never wider than requested, even before chmod undoes the umask.
  await mkdir(directory, { recursive: true, mode });
  if (mode !== undefined) await chmod(directory, mode);
  await syncDirectory(path.dirname(directory));
}
export async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
/** Copy files from source and install the supplied destination link text. */
export async function copyTree(source: string, target: string, expected: Inventory): Promise<void> {
  for (const [relative, entry] of Object.entries(expected)) {
    const to = path.join(target, relative);
    await assertUnredirected(entry.kind === 'link' ? path.dirname(to) : to);
    if (entry.kind === 'directory') {
      await mkdir(to, { recursive: true, mode: entry.mode | 0o700 });
      await chmod(to, entry.mode | 0o700);
    } else if (entry.kind === 'link') {
      await mkdir(path.dirname(to), { recursive: true });
      if (await info(to)) {
        if (!(await info(to))?.isSymbolicLink() || (await readlink(to)) !== entry.digest)
          throw new Error(`Migration link changed: ${to}`);
      } else await symlink(entry.digest, to);
    } else {
      await mkdir(path.dirname(to), { recursive: true });
      if (await info(to)) await chmod(to, entry.mode | 0o600);
      await copyFile(path.join(source, relative), to);
      await chmod(to, entry.mode);
      const handle = await open(to, 'r');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
  }
  for (const [relative, entry] of Object.entries(expected).reverse())
    if (entry.kind === 'directory') {
      await chmod(path.join(target, relative), entry.mode);
      await syncDirectory(path.join(target, relative));
    }
}
export async function removeVerifiedSource(
  source: string,
  target: string,
  expected: Inventory,
  targetExpected = expected,
): Promise<void> {
  await assertIdentity(target, targetExpected);
  if (await info(source)) {
    // A crash can interrupt recursive unlink. Only the journal's remaining entries may disappear.
    await assertIdentity(source, expected, true);
    await rm(source, { recursive: true });
    await syncDirectory(path.dirname(source));
  }
}
