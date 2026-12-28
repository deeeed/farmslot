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
  realpath,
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
import {
  type FileIdentity,
  type Inventory,
  inventory,
} from '@farmslot/protocol/node/tree-fingerprint';

import type { MoveStep } from './paths-migrate-plan.js';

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
type LinkEntry = Pick<FileIdentity, 'kind' | 'digest'>;
type LinkLookup = (file: string) => Promise<LinkEntry | undefined>;

async function filesystemEntry(file: string): Promise<LinkEntry | undefined> {
  const value = await info(file);
  if (!value) return undefined;
  return {
    kind: value.isSymbolicLink() ? 'link' : value.isDirectory() ? 'directory' : 'file',
    digest: value.isSymbolicLink() ? await readlink(file) : '',
  };
}

/** Walk before normalizing: a symlink followed by /.. traverses its real parent. */
async function resolveLink(link: string, lookup: LinkLookup): Promise<string> {
  const components = (target: string) =>
    target
      .split(path.sep)
      .filter(Boolean)
      .concat(target.endsWith(path.sep) ? ['.'] : []);
  let pending = components(link);
  let resolved = path.parse(link).root;
  let hops = 0;
  while (pending.length) {
    const part = pending.shift()!;
    if (part === '.') continue;
    if (part === '..') {
      resolved = path.dirname(resolved);
      continue;
    }
    const file = path.join(resolved, part);
    const value = await lookup(file);
    if (!value) throw new Error(`Migration symlink would dangle: ${link} -> ${file}`);
    if (value.kind === 'link') {
      if (++hops > 40) throw new Error(`Migration symlink cycles: ${link}`);
      if (path.isAbsolute(value.digest)) resolved = path.parse(value.digest).root;
      pending = [...components(value.digest), ...pending];
    } else {
      if (pending.length && value.kind !== 'directory')
        throw new Error(`Migration symlink traverses a file: ${link}`);
      resolved = file;
    }
  }
  return resolved;
}

/** Moves by path, so finding the owner of a path does not scan every step. */
export class MoveIndex {
  readonly moves: MoveStep[];
  private readonly sources = new Map<string, MoveStep>();
  private readonly targets = new Map<string, MoveStep>();
  private readonly sourceParents = new Set<string>();
  private readonly targetParents = new Set<string>();

  private readonly removed: Set<string>;

  /** `removed` lists source directories that no longer exist once the migration completes. */
  constructor(steps: readonly { kind: string }[], removed: readonly { path: string }[]) {
    this.removed = new Set(removed.map((directory) => directory.path));
    this.moves = steps.filter((step): step is MoveStep => step.kind === 'move');
    for (const step of this.moves) {
      this.sources.set(step.source, step);
      this.targets.set(step.target, step);
      addAncestors(this.sourceParents, step.source);
      addAncestors(this.targetParents, step.target);
    }
  }
  fromSource(file: string): MoveStep | undefined {
    return nearest(this.sources, file);
  }
  fromTarget(file: string): MoveStep | undefined {
    return nearest(this.targets, file);
  }
  holdsSource(directory: string): boolean {
    return this.sourceParents.has(directory);
  }
  isRemoved(directory: string): boolean {
    return this.removed.has(directory);
  }
  holdsTarget(directory: string): boolean {
    return this.targetParents.has(directory);
  }
}
function addAncestors(known: Set<string>, file: string): void {
  for (const parent of ancestors(file)) {
    if (known.has(parent)) return;
    known.add(parent);
  }
}
function nearest(steps: Map<string, MoveStep>, file: string): MoveStep | undefined {
  for (const current of ancestors(file)) {
    const step = steps.get(current);
    if (step) return step;
  }
  return undefined;
}

/** The journal's original inventory also resolves links during resume and rollback. */
function originalLookup(index: MoveIndex, owner: string): LinkLookup {
  return async (file) => {
    const source = index.fromSource(file);
    if (source && source.source !== owner)
      throw new Error(`Migration symlink traverses another migration source: ${source.source}`);
    if (source) return source.expected[path.relative(source.source, file)];
    if (index.holdsSource(file)) return { kind: 'directory', digest: '' };
    const entry = await filesystemEntry(file);
    if (entry && entry.kind !== 'link') {
      // A case-insensitive volume also opens a migrated path under another spelling.
      const actual = await realpath(file);
      if (actual !== file && (index.fromSource(actual) || index.isRemoved(actual)))
        throw new Error(`Migration symlink spells ${actual} differently: ${file}`);
    }
    return entry;
  };
}

/** The journal keeps original link text; only the destination inventory is translated. */
export async function movedInventory(step: MoveStep, index: MoveIndex): Promise<Inventory> {
  const lookup = originalLookup(index, step.source);
  const translated: Inventory = {};
  for (const [relative, entry] of Object.entries(step.expected)) {
    if (entry.kind !== 'link' || !path.isAbsolute(entry.digest)) continue;
    const target = await resolveLink(entry.digest, lookup);
    if (within(step.source, target))
      translated[relative] = {
        ...entry,
        digest: path.join(step.target, path.relative(step.source, target)),
      };
  }
  return Object.keys(translated).length ? { ...step.expected, ...translated } : step.expected;
}

/** Resolve both trees and refuse any link whose real target changes during the move. */
export async function assertMigratedLinks(index: MoveIndex): Promise<void> {
  const destinations = new Map<MoveStep, Inventory>();
  for (const step of index.moves) destinations.set(step, await movedInventory(step, index));
  const after: LinkLookup = async (file) => {
    const destination = index.fromTarget(file);
    if (destination)
      return destinations.get(destination)?.[path.relative(destination.target, file)];
    if (index.fromSource(file) || index.isRemoved(file)) return undefined;
    // The migration creates these parents before installing any tree.
    if (index.holdsTarget(file)) return { kind: 'directory', digest: '' };
    return filesystemEntry(file);
  };
  for (const [step, destination] of destinations)
    for (const [relative, entry] of Object.entries(destination)) {
      if (entry.kind !== 'link') continue;
      const original = await resolveLink(
        path.join(step.source, relative),
        originalLookup(index, step.source),
      );
      const owner = index.fromSource(original);
      const expected = owner
        ? path.join(owner.target, path.relative(owner.source, original))
        : original;
      const link = path.join(step.target, relative);
      if ((await resolveLink(link, after)) !== expected)
        throw new Error(`Migration symlink target would change: ${link}`);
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
