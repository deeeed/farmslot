import { createHash, type Hash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isRecord } from '@farmslot/protocol';
import { excludeDirFromSpotlight } from '@farmslot/protocol/node/spotlight-exclude';

import type { TaskRetainedInput } from './execution-provenance.js';

const ignored = new Set(['.git', '.omc', '.omx']);
const workspaceIgnored = new Set([
  'node_modules',
  '.cache',
  '.expo',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.DS_Store',
  'coverage',
]);

interface InputRetentionOptions {
  dependencies?: boolean;
  onDependency?: (input: TaskRetainedInput) => void;
}

/** One directory, link or file of a retained tree, as lstat saw it before any read. */
export interface TaskInputEntry {
  file: string;
  stat: fs.BigIntStats;
  /** A symbolic link's target. */
  target?: string;
}

export function ensureTaskPinStore(store: string): void {
  fs.mkdirSync(store, { recursive: true });
  excludeDirFromSpotlight(store);
}

const everyInput = (): boolean => true;

/** Visit overlapping retained trees once, in one order, with the roots that hold each entry. */
export function walkTaskInputs(
  roots: readonly string[],
  visit: (entry: TaskInputEntry, holders: readonly string[]) => void,
  include: (file: string) => boolean = everyInput,
): void {
  const pending = new Set(roots.map((root) => path.resolve(root)));
  const visited = new Set<string>();
  const walk = (file: string, parents: readonly string[]): void => {
    const isRoot = pending.has(file);
    const holders = isRoot ? [...parents, file] : parents;
    if (isRoot) visited.add(file);
    const stat = fs.lstatSync(file, { bigint: true });
    if (stat.isDirectory()) {
      visit({ file, stat }, holders);
      for (const name of fs.readdirSync(file).sort()) {
        const child = path.join(file, name);
        if (!ignored.has(name) && include(child)) walk(child, holders);
      }
    } else if (stat.isSymbolicLink()) visit({ file, stat, target: fs.readlinkSync(file) }, holders);
    else if (stat.isFile()) visit({ file, stat }, holders);
    else throw new Error(`Unsupported task input: ${file}`);
  };
  // Ancestors first. Explicit roots under an ignored directory or a symlink
  // are still visited separately, as they were by independent verification.
  for (const root of [...pending].sort((a, b) => a.length - b.length)) {
    if (!visited.has(root)) walk(root, []);
  }
}

/** Verify overlapping retained trees with one read per file, preserving each root's digest. */
export function taskInputDigests(
  roots: readonly string[],
  include: (file: string) => boolean = everyInput,
  onEntry?: (entry: TaskInputEntry) => void,
): string[] {
  const hashes = new Map<string, Hash>(
    roots.map((root) => [path.resolve(root), createHash('sha256')]),
  );
  walkTaskInputs(
    roots,
    (entry, holders) => {
      const { file, stat, target } = entry;
      onEntry?.(entry);
      const content = stat.isFile() ? fs.readFileSync(file) : undefined;
      for (const root of holders) {
        const hash = hashes.get(root)!;
        const relative = path.relative(root, file);
        if (content) {
          hash.update(`f\0${relative}\0${stat.mode & 0o111n}\0${stat.size}\0`);
          hash.update(content);
          hash.update('\0');
        } else
          hash.update(target === undefined ? `d\0${relative}\0` : `l\0${relative}\0${target}\0`);
      }
    },
    include,
  );
  const digests = new Map([...hashes].map(([root, hash]) => [root, hash.digest('hex')]));
  return roots.map((root) => digests.get(path.resolve(root))!);
}

/** Content and executable modes, including installed dependencies and link targets. */
export function taskInputDigest(root: string): string {
  return taskInputDigests([root])[0]!;
}

/** Scripted fixtures reuse an installation without reading local credentials. */
export function taskInstallationDigests(roots: readonly string[]): string[] {
  return taskInputDigests(roots, (file) => {
    const name = path.basename(file);
    return (
      name !== '.npmrc' &&
      name !== '.env' &&
      !(name.startsWith('.env.') && !['.env.example', '.env.template'].includes(name))
    );
  });
}

/**
 * Give the owner full access to every directory under `root`. A source can hold read-only
 * directories (staged skills bundles are 0500), whose entries cannot be moved or removed.
 * Files keep their modes and symlinks are never followed.
 */
function ensureOwnerWritableDirsSync(root: string): void {
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory()) return;
  if ((stat.mode & 0o700) !== 0o700) fs.chmodSync(root, stat.mode | 0o700);
  for (const name of fs.readdirSync(root)) ensureOwnerWritableDirsSync(path.join(root, name));
}

/** Remove a pin tree, including read-only directories. A missing tree is already removed. */
export function removeTaskPinTreeSync(root: string): void {
  try {
    ensureOwnerWritableDirsSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  fs.rmSync(root, { recursive: true, force: true });
}

/**
 * Move a staged copy into place. The pin store often sits on another volume than the system temp
 * directory (an external disk), where rename fails with EXDEV: copy beside the destination there,
 * then rename on its own volume so the destination still appears whole or not at all.
 */
function moveStagedInput(copy: string, destination: string): void {
  try {
    fs.renameSync(copy, destination);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
  }
  const sibling = fs.mkdtempSync(path.join(path.dirname(destination), '.farmslot-task-pin-'));
  try {
    const moved = path.join(sibling, 'input');
    // Without a filter Node's native copy applies the umask, which can drop exec bits and so
    // change the digest. The filtered copy keeps every mode.
    fs.cpSync(copy, moved, { recursive: true, verbatimSymlinks: true, filter: () => true });
    fs.renameSync(moved, destination);
  } finally {
    removeTaskPinTreeSync(sibling);
  }
}

const within = (root: string, file: string): boolean =>
  file === root || file.startsWith(`${root}${path.sep}`);

/** Generalized task-local pinning; never installs packages or changes a global pointer. */
export function retainTaskInput(
  source: string,
  destination: string,
  excluded: readonly string[] = [],
  options: InputRetentionOptions = {},
): TaskRetainedInput {
  source = fs.realpathSync(source);
  destination = path.resolve(destination);
  if (destination === source) throw new Error('A retained input cannot replace its source.');
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const staging = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'farmslot-task-pin-')));
  const copy = path.join(staging, 'input');
  try {
    const mappings = new Map<string, string>();
    const links: Array<{ original: string; retained: string }> = [];
    const copySource = (original: string, retained: string): void => {
      let selectedFiles: string[] | undefined;
      if (
        options.dependencies &&
        original === source &&
        !original.split(path.sep).includes('node_modules')
      ) {
        const manifest: unknown = JSON.parse(
          fs.readFileSync(path.join(original, 'package.json'), 'utf8'),
        );
        if (isRecord(manifest) && manifest.files !== undefined) {
          if (
            !Array.isArray(manifest.files) ||
            !manifest.files.every(
              (entry) =>
                typeof entry === 'string' &&
                !path.isAbsolute(entry) &&
                !entry.split('/').includes('..'),
            )
          )
            throw new Error('Tooling workspace files must be contained relative paths.');
          selectedFiles = [
            ...fs.globSync([...manifest.files, 'package.json'], {
              cwd: original,
              exclude: ['**/node_modules', '**/.git'],
            }),
          ];
        }
      }
      mappings.set(original, retained);
      fs.cpSync(original, retained, {
        recursive: true,
        verbatimSymlinks: true,
        mode: fs.constants.COPYFILE_FICLONE,
        filter: (file) => {
          const name = path.basename(file);
          const relative = path.relative(original, file);
          if (
            selectedFiles &&
            relative &&
            !selectedFiles.some(
              (selected) =>
                relative === selected ||
                relative.startsWith(`${selected}${path.sep}`) ||
                selected.startsWith(`${relative}${path.sep}`),
            )
          )
            return false;

          return (
            !ignored.has(name) &&
            name !== '.npmrc' &&
            name !== '.env' &&
            !(name.startsWith('.env.') && !['.env.example', '.env.template'].includes(name)) &&
            !(
              options.dependencies &&
              file !== original &&
              (workspaceIgnored.has(name) || name === '.env' || name.startsWith('.env.'))
            ) &&
            !excluded.some((root) => within(root, file))
          );
        },
      });
      ensureOwnerWritableDirsSync(retained);
      const visit = (file: string): void => {
        const stat = fs.lstatSync(file);
        if (stat.isDirectory())
          for (const name of fs.readdirSync(file)) visit(path.join(file, name));
        else if (stat.isSymbolicLink())
          links.push({
            original: path.join(original, path.relative(retained, file)),
            retained: file,
          });
      };
      visit(retained);
    };
    copySource(source, copy);
    const resolveDependency = (owner: string, name: string): string | undefined => {
      let directory = owner;
      for (;;) {
        const candidate = path.join(directory, 'node_modules', name);
        if (fs.existsSync(path.join(candidate, 'package.json'))) return fs.realpathSync(candidate);
        const parent = path.dirname(directory);
        if (parent === directory) return undefined;
        directory = parent;
      }
    };
    const retainDependencies = (original: string, retained: string, root = false): void => {
      const manifest: unknown = JSON.parse(
        fs.readFileSync(path.join(original, 'package.json'), 'utf8'),
      );
      if (!isRecord(manifest)) throw new Error(`Invalid dependency manifest: ${original}`);
      const fields =
        root && !original.split(path.sep).includes('node_modules')
          ? ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
          : ['dependencies', 'optionalDependencies', 'peerDependencies'];
      const dependencies = new Map<string, boolean>();
      const peerDependencies = new Set<string>();
      for (const field of fields) {
        const declared = manifest[field];
        if (declared === undefined) continue;
        if (!isRecord(declared)) throw new Error(`Invalid ${field}: ${original}`);
        for (const [name, version] of Object.entries(declared)) {
          if (typeof version !== 'string' || !/^(?:@[^/]+\/)?[^/@.][^/]*$/.test(name))
            throw new Error(`Invalid dependency declaration: ${name}`);
          if (field === 'peerDependencies') {
            if (dependencies.has(name)) continue;
            peerDependencies.add(name);
          }
          const peerMeta = isRecord(manifest.peerDependenciesMeta)
            ? manifest.peerDependenciesMeta[name]
            : undefined;
          const optionalPeer =
            field === 'peerDependencies' && isRecord(peerMeta) && peerMeta.optional === true;
          dependencies.set(name, field === 'optionalDependencies' || optionalPeer);
        }
      }
      for (const [name, optional] of dependencies) {
        // Hoisted packages may receive peers from the selected owning workspace.
        const dependency =
          resolveDependency(original, name) ??
          (peerDependencies.has(name) ? resolveDependency(source, name) : undefined);
        if (!dependency) {
          if (optional) continue;
          throw new Error(`Declared task dependency ${name} is not installed for ${original}.`);
        }
        const destination = path.join(retained, 'node_modules', name);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        const existing = mappings.get(dependency);
        if (existing)
          fs.symlinkSync(path.relative(path.dirname(destination), existing) || '.', destination);
        else {
          copySource(dependency, destination);
          retainDependencies(dependency, destination);
        }
        const dependencyManifest: unknown = JSON.parse(
          fs.readFileSync(path.join(dependency, 'package.json'), 'utf8'),
        );
        if (!isRecord(dependencyManifest))
          throw new Error(`Invalid dependency manifest: ${dependency}`);
        const bins =
          typeof dependencyManifest.bin === 'string'
            ? { [name.split('/').at(-1)!]: dependencyManifest.bin }
            : dependencyManifest.bin;
        if (isRecord(bins))
          for (const [bin, entry] of Object.entries(bins)) {
            if (typeof entry !== 'string' || bin.includes('/') || bin === '..')
              throw new Error(`Invalid dependency binary: ${bin}`);
            const target = path.resolve(destination, entry);
            if (!within(destination, target))
              throw new Error(`Dependency binary escapes its package: ${bin}`);
            const link = path.join(retained, 'node_modules', '.bin', bin);
            fs.mkdirSync(path.dirname(link), { recursive: true });
            if (!fs.existsSync(link))
              fs.symlinkSync(path.relative(path.dirname(link), target), link);
          }
      }
    };
    if (options.dependencies) retainDependencies(source, copy, true);
    for (const link of links) {
      const target = fs.realpathSync(link.original);
      const selected = [...mappings]
        .filter(([root]) => within(root, target))
        .sort(([a], [b]) => b.length - a.length)[0];
      if (!selected)
        throw new Error(`Task input has a dependency outside its installation: ${link.original}`);
      const mapped = path.join(selected[1], path.relative(selected[0], target));
      if (!fs.existsSync(mapped))
        throw new Error(`Task input dependency was excluded: ${link.original}`);
      fs.unlinkSync(link.retained);
      fs.symlinkSync(path.relative(path.dirname(link.retained), mapped) || '.', link.retained);
    }
    // One read per file: the dependencies are digested inside the copy that holds them.
    const dependencies = [...mappings].filter(([original]) => original !== source);
    const [sha256, ...dependencyDigests] = taskInputDigests([
      copy,
      ...dependencies.map(([, retained]) => retained),
    ]);
    moveStagedInput(copy, destination);
    for (const [index, [original, retained]] of dependencies.entries())
      options.onDependency?.({
        source: original,
        path: path.join(destination, path.relative(copy, retained)),
        sha256: dependencyDigests[index]!,
      });
    return { source, path: destination, sha256: sha256! };
  } finally {
    removeTaskPinTreeSync(staging);
  }
}
