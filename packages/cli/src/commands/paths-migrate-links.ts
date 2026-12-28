/** Which tree owns a path, and what a move does to the symlinks inside the trees it takes. */
import { type Dirent, readdirSync } from 'node:fs';
import { readlink, realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  ancestors,
  existingParent,
  type FileIdentity,
  info,
  type Inventory,
  inventory,
  within,
} from './paths-migrate-io.js';
import type { MigrationPlan, MoveStep, PathMapping } from './paths-migrate-plan.js';

/** The root, every symlink, and the read-only directories that hold one. */
export async function rootAndLinks(root: string): Promise<Inventory> {
  const result: Inventory = {};
  const add = async (file: string) => {
    const value = (await info(file))!;
    const kind = value.isSymbolicLink() ? 'link' : value.isDirectory() ? 'directory' : 'file';
    result[path.relative(root, file)] = {
      kind,
      mode: value.mode & 0o777,
      bytes: 0,
      digest: kind === 'link' ? await readlink(file) : '',
    };
    return kind;
  };
  if ((await add(root)) !== 'directory') return result;
  const pending = [root];
  for (let directory; (directory = pending.pop()) !== undefined; ) {
    // Names and types only, and synchronous: a farm holds millions of files.
    const entries: Dirent[] = readdirSync(directory, { withFileTypes: true });
    for (const entry of entries)
      if (entry.isDirectory()) pending.push(path.join(directory, entry.name));
      else if (entry.isSymbolicLink()) {
        await add(path.join(directory, entry.name));
        if (!((await info(directory))!.mode & 0o200)) await add(directory);
      }
  }
  return result;
}
/** Record every file's hash, so the copy can be verified before the original is removed. */
export async function hashForCopy(step: MoveStep): Promise<void> {
  step.method = 'copy';
  delete step.relinks;
  step.expected = await inventory(step.source);
  step.bytes = Object.values(step.expected).reduce((sum, entry) => sum + entry.bytes, 0);
  delete step.linksOnly;
}
/** A rename takes the tree as it is, so only its links need reading. A copy hashes every file. */
export async function planMove({ source, target }: PathMapping): Promise<MoveStep> {
  const step: MoveStep = { kind: 'move', source, target, method: 'rename', bytes: 0, expected: {} };
  const parent = await info(await existingParent(path.dirname(target)));
  if ((await info(source))?.dev !== parent?.dev) await hashForCopy(step);
  else {
    step.linksOnly = true;
    step.expected = await rootAndLinks(source);
  }
  return step;
}

type LinkEntry = Pick<FileIdentity, 'kind' | 'digest'>;
type LinkLookup = (file: string) => Promise<LinkEntry | undefined>;

/** The operating system cannot follow this link either; `at` is where it stops. */
class BrokenLink extends Error {
  constructor(
    message: string,
    readonly at: string,
  ) {
    super(message);
  }
}

async function filesystemEntry(file: string): Promise<LinkEntry | undefined> {
  const value = await info(file);
  if (!value) return undefined;
  return {
    kind: value.isSymbolicLink() ? 'link' : value.isDirectory() ? 'directory' : 'file',
    digest: value.isSymbolicLink() ? await readlink(file) : '',
  };
}

/** Walk before normalizing: a symlink followed by /.. traverses its real parent. */
async function resolveLink(start: string, lookup: LinkLookup, link = start): Promise<string> {
  const components = (target: string) =>
    target
      .split(path.sep)
      .filter(Boolean)
      .concat(target.endsWith(path.sep) ? ['.'] : []);
  let pending = components(start);
  let resolved = path.parse(start).root;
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
    if (!value) throw new BrokenLink(`Migration symlink would dangle: ${link} -> ${file}`, file);
    if (value.kind === 'link') {
      if (++hops > 40) throw new BrokenLink(`Migration symlink cycles: ${link}`, file);
      if (path.isAbsolute(value.digest)) resolved = path.parse(value.digest).root;
      pending = [...components(value.digest), ...pending];
    } else {
      if (pending.length && value.kind !== 'directory')
        throw new BrokenLink(`Migration symlink traverses a file: ${link} -> ${file}`, file);
      resolved = file;
    }
  }
  return resolved;
}

/** The link's real target, or where it breaks. Every other failure is thrown. */
async function follow(link: string, lookup: LinkLookup): Promise<string | BrokenLink> {
  try {
    return await resolveLink(link, lookup);
  } catch (error) {
    if (error instanceof BrokenLink) return error;
    throw error;
  }
}

type MigrationLayout = Pick<MigrationPlan, 'steps' | 'sourceDirs' | 'journal'>;
/** Moves by path, so finding the owner of a path does not scan every step. */
export class MoveIndex {
  readonly moves: MoveStep[];
  private readonly sources = new Map<string, MoveStep>();
  private readonly targets = new Map<string, MoveStep>();
  private readonly sourceParents = new Set<string>();
  private readonly targetParents = new Set<string>();

  private readonly written = new Set<string>();
  private readonly writtenParents = new Set<string>();
  /** Source directories that no longer exist once the migration completes. */
  private readonly removed: Set<string>;

  constructor({ steps, sourceDirs, journal }: MigrationLayout) {
    this.removed = new Set(sourceDirs.map((directory) => directory.path));
    this.moves = steps.filter((step) => step.kind === 'move');
    const writes = steps.filter((step) => step.kind === 'write').map((step) => step.target);
    for (const file of [journal, ...writes]) {
      this.written.add(file);
      addAncestors(this.writtenParents, path.dirname(file));
    }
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
    return this.targetParents.has(directory) || this.writtenParents.has(directory);
  }
  /** A file the migration itself writes. */
  isWritten(file: string): boolean {
    return this.written.has(file);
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

/** Where a renamed tree is now. */
async function treeRoot(step: MoveStep): Promise<string> {
  return (await info(step.source)) ? step.source : step.target;
}
/** An entry of a moving tree. Files a rename did not record are read wherever the tree is now. */
async function treeEntry(
  step: MoveStep,
  entries: Inventory,
  relative: string,
): Promise<LinkEntry | undefined> {
  if (entries[relative] || !step.linksOnly) return entries[relative];
  return filesystemEntry(path.join(await treeRoot(step), relative));
}
/** The journal's original inventory also resolves links during resume and rollback. */
function originalLookup(index: MoveIndex, owner: string, link: string): LinkLookup {
  return async (file) => {
    const source = index.fromSource(file);
    if (source && source.source !== owner)
      throw new Error(
        `Migration symlink traverses another migration source: ${link} -> ${source.source}`,
      );
    if (source) return treeEntry(source, source.expected, path.relative(source.source, file));
    if (index.holdsSource(file)) return { kind: 'directory', digest: '' };
    const entry = await filesystemEntry(file);
    if (entry && entry.kind !== 'link') {
      // A case-insensitive volume also opens a migrated path under another spelling.
      const actual = await realpath(file);
      if (actual !== file && (index.fromSource(actual) || index.isRemoved(actual)))
        throw new Error(`Migration symlink spells ${actual} differently: ${link} -> ${file}`);
    }
    return entry;
  };
}

/**
 * The journal keeps original link text; only the destination inventory is translated. A link that
 * is already broken keeps its text; `inspectLinks` decides whether that is acceptable.
 */
export async function movedInventory(
  step: MoveStep,
  index: MoveIndex,
  refuse: (error: unknown) => void = (error) => {
    throw error;
  },
): Promise<Inventory> {
  const translated: Inventory = {};
  if (step.relinks) {
    for (const [relative, digest] of Object.entries(step.relinks))
      translated[relative] = { ...step.expected[relative], digest };
    return { ...step.expected, ...translated };
  }
  for (const [relative, entry] of Object.entries(step.expected)) {
    if (entry.kind !== 'link' || !path.isAbsolute(entry.digest)) continue;
    const link = path.join(step.source, relative);
    try {
      const lookup = originalLookup(index, step.source, link);
      const target = await resolveLink(entry.digest, lookup, link);
      if (within(step.source, target))
        translated[relative] = {
          ...entry,
          digest: path.join(step.target, path.relative(step.source, target)),
        };
    } catch (error) {
      if (!(error instanceof BrokenLink)) refuse(error);
    }
  }
  return Object.keys(translated).length ? { ...step.expected, ...translated } : step.expected;
}

export interface LinkReport {
  /** One message for each link that the migration would break or redirect. */
  refused: string[];
  /** Links that were broken before the migration, at a path it does not own. */
  broken: { path: string; missing: string }[];
}
/** Resolve every link in both layouts. Its real target must not change during the move. */
export async function inspectLinks(index: MoveIndex, home: string): Promise<LinkReport> {
  const refused = new Set<string>();
  const broken: LinkReport['broken'] = [];
  const refuse = (error: unknown) => {
    refused.add(error instanceof Error ? error.message : String(error));
  };
  const destinations = new Map<MoveStep, Inventory>();
  for (const step of index.moves) destinations.set(step, await movedInventory(step, index, refuse));
  const after: LinkLookup = async (file) => {
    if (index.isWritten(file)) return { kind: 'file', digest: '' };
    const step = index.fromTarget(file);
    if (step) return treeEntry(step, destinations.get(step)!, path.relative(step.target, file));
    if (index.fromSource(file) || index.isRemoved(file)) return undefined;
    // The migration creates these parents before installing any tree.
    if (index.holdsTarget(file)) return { kind: 'directory', digest: '' };
    return filesystemEntry(file);
  };
  const owned = (file: string) =>
    within(home, file) || !!index.fromSource(file) || index.isRemoved(file);
  const inspect = async (step: MoveStep, relative: string) => {
    const source = path.join(step.source, relative);
    const link = path.join(step.target, relative);
    const original = await follow(source, originalLookup(index, step.source, source));
    const moved = await follow(link, after);
    if (original instanceof BrokenLink) {
      if (owned(original.at))
        throw new Error(`Migration symlink is already broken: ${source} -> ${original.at}`);
      // Broken in both layouts, so moving it changes nothing.
      if (moved instanceof BrokenLink) broken.push({ path: source, missing: original.at });
      else throw new Error(`Migration symlink target would change: ${link}`);
      return;
    }
    if (moved instanceof BrokenLink) throw moved;
    const owner = index.fromSource(original);
    const expected = owner
      ? path.join(owner.target, path.relative(owner.source, original))
      : original;
    if (moved !== expected) throw new Error(`Migration symlink target would change: ${link}`);
  };
  for (const step of index.moves)
    for (const [relative, entry] of Object.entries(step.expected))
      if (entry.kind === 'link')
        try {
          // A renamed tree stays in use, so a link may have been deleted before a rollback.
          if (step.linksOnly && !(await info(path.join(await treeRoot(step), relative)))) continue;
          await inspect(step, relative);
        } catch (error) {
          refuse(error);
        }
  return { refused: [...refused].sort(), broken };
}
export async function assertMigratedLinks(index: MoveIndex, home: string): Promise<void> {
  const { refused } = await inspectLinks(index, home);
  if (refused.length) throw new Error(refused.join('\n'));
}
/** Keep the exact new text of each link a rename rewrites: rollback must recognise it later. */
export async function planRelinks(index: MoveIndex): Promise<void> {
  for (const step of index.moves) {
    if (!step.linksOnly) continue;
    const moved = await movedInventory(step, index);
    step.relinks = Object.fromEntries(
      Object.keys(moved)
        .filter((relative) => moved[relative] !== step.expected[relative])
        .map((relative) => [relative, moved[relative].digest]),
    );
  }
}
