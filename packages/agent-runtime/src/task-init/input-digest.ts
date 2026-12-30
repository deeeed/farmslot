import { createHash, type Hash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ignored = new Set(['.git', '.omc', '.omx']);

/** Reads in flight at once: a pin holds tens of thousands of small, usually uncached files. */
const MAX_READS = 64;
const MAX_READ_BYTES = 64 * 1024 * 1024;

type Include = (file: string) => boolean;

interface InputDigestState {
  root: string;
  hash: Hash;
}

interface InputEntry {
  file: string;
  stat: fs.Stats;
  /** Every requested root this entry belongs to. */
  active: readonly InputDigestState[];
}

/** Entries no retained input holds: repository state and local credentials. */
export const neverRetained = (name: string): boolean =>
  ignored.has(name) ||
  name === '.npmrc' ||
  name === '.env' ||
  (name.startsWith('.env.') && !['.env.example', '.env.template'].includes(name));

const installationInput: Include = (file) => !neverRetained(path.basename(file));

/** Overlapping trees, listed once each in digest order. */
function listInputs(roots: readonly string[], include: Include) {
  const states = new Map<string, InputDigestState>();
  for (const root of roots) {
    const absolute = path.resolve(root);
    if (!states.has(absolute)) states.set(absolute, { root: absolute, hash: createHash('sha256') });
  }
  const entries: InputEntry[] = [];
  const visited = new Set<string>();
  const walk = (file: string, parents: readonly InputDigestState[]): void => {
    const state = states.get(file);
    const active = state ? [...parents, state] : parents;
    if (state) visited.add(file);
    const stat = fs.lstatSync(file);
    if (!stat.isDirectory() && !stat.isSymbolicLink() && !stat.isFile())
      throw new Error(`Unsupported task input: ${file}`);
    entries.push({ file, stat, active });
    if (!stat.isDirectory()) return;
    for (const name of fs.readdirSync(file).sort()) {
      const child = path.join(file, name);
      if (!ignored.has(name) && include(child)) walk(child, active);
    }
  };
  // Ancestors first. Explicit roots under an ignored directory or a symlink
  // are still visited separately, as they were by independent verification.
  for (const root of [...states.keys()].sort((a, b) => a.length - b.length)) {
    if (!visited.has(root)) walk(root, []);
  }
  const digests = (): string[] => {
    const settled = new Map([...states].map(([root, state]) => [root, state.hash.digest('hex')]));
    return roots.map((root) => settled.get(path.resolve(root))!);
  };
  return { entries, digests };
}

function updateDigests({ file, stat, active }: InputEntry, content?: Buffer): void {
  if (content) {
    for (const entry of active) {
      entry.hash.update(
        `f\0${path.relative(entry.root, file)}\0${stat.mode & 0o111}\0${stat.size}\0`,
      );
      entry.hash.update(content);
      entry.hash.update('\0');
    }
    return;
  }
  const target = stat.isSymbolicLink() ? fs.readlinkSync(file) : undefined;
  for (const entry of active) {
    const relative = path.relative(entry.root, file);
    entry.hash.update(target === undefined ? `d\0${relative}\0` : `l\0${relative}\0${target}\0`);
  }
}

/** Verify overlapping retained trees with one read per file, preserving each root's digest. */
export function taskInputDigests(
  roots: readonly string[],
  include: Include = () => true,
): string[] {
  const { entries, digests } = listInputs(roots, include);
  for (const entry of entries)
    updateDigests(entry, entry.stat.isFile() ? fs.readFileSync(entry.file) : undefined);
  return digests();
}

/**
 * The digests of `taskInputDigests`, from the same bytes hashed in the same order. Only the reads
 * overlap: one at a time, a pin whose files are not cached takes many times longer.
 */
export async function readTaskInputDigests(
  roots: readonly string[],
  include: Include = () => true,
): Promise<string[]> {
  const { entries, digests } = listInputs(roots, include);
  // A failed read is held as a result until its turn, so it is never an unhandled rejection.
  const reads = new Map<number, Promise<{ content: Buffer } | { error: unknown }>>();
  let next = 0;
  let pendingBytes = 0;
  const readAhead = (current: number): void => {
    for (; next < entries.length && reads.size < MAX_READS; next++) {
      const { file, stat } = entries[next]!;
      if (!stat.isFile()) continue;
      if (next > current && pendingBytes + stat.size > MAX_READ_BYTES) return;
      reads.set(
        next,
        fs.promises.readFile(file).then(
          (content) => ({ content }),
          (error: unknown) => ({ error }),
        ),
      );
      pendingBytes += stat.size;
    }
  };
  try {
    for (const [index, entry] of entries.entries()) {
      readAhead(index);
      const read = await reads.get(index);
      if (read && 'error' in read) throw read.error;
      if (reads.delete(index)) pendingBytes -= entry.stat.size;
      updateDigests(entry, read?.content);
    }
  } finally {
    // A failed read ends the pass; the others settle before the caller removes the tree.
    await Promise.all(reads.values());
  }
  return digests();
}

/** Content and executable modes, including installed dependencies and link targets. */
export function taskInputDigest(root: string): string {
  return taskInputDigests([root])[0]!;
}

/** Scripted fixtures reuse an installation without reading local credentials. */
export function taskInstallationDigests(roots: readonly string[]): string[] {
  return taskInputDigests(roots, installationInput);
}

export async function readTaskInstallationDigests(roots: readonly string[]): Promise<string[]> {
  return readTaskInputDigests(roots, installationInput);
}
