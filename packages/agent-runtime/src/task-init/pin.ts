import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isRecord } from '@farmslot/protocol';
import { excludeDirFromSpotlight } from '@farmslot/protocol/node/spotlight-exclude';

import { cloneInputTree } from './clone-tree.js';
import { copyInputTree } from './copy-tree.js';
import type { TaskRetainedInput } from './execution-provenance.js';
import { neverRetained, readTaskInputDigests } from './input-digest.js';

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

export function ensureTaskPinStore(store: string): void {
  fs.mkdirSync(store, { recursive: true });
  excludeDirFromSpotlight(store);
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

type RetainDependencies = (original: string, retained: string, root?: boolean) => Promise<void>;

/** Generalized task-local pinning; never installs packages or changes a global pointer. */
export async function retainTaskInput(
  source: string,
  destination: string,
  excluded: readonly string[] = [],
  options: InputRetentionOptions = {},
): Promise<TaskRetainedInput> {
  source = fs.realpathSync(source);
  destination = path.resolve(destination);
  if (destination === source) throw new Error('A retained input cannot replace its source.');
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const staging = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'farmslot-task-pin-')));
  const copy = path.join(staging, 'input');
  try {
    const mappings = new Map<string, string>();
    const links: Array<{ original: string; retained: string }> = [];
    const copySource = async (original: string, retained: string): Promise<void> => {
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
      const copied = await copyInputTree(original, retained, (file) => {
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
          !neverRetained(name) &&
          !(
            options.dependencies &&
            file !== original &&
            (workspaceIgnored.has(name) || name === '.env' || name.startsWith('.env.'))
          ) &&
          !excluded.some((root) => within(root, file))
        );
      });
      links.push(...copied);
    };
    await copySource(source, copy);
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
    const retainDependencies: RetainDependencies = async (original, retained, root = false) => {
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
          await copySource(dependency, destination);
          await retainDependencies(dependency, destination);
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
    if (options.dependencies) await retainDependencies(source, copy, true);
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
    // Dependencies sit inside the copy: one pass reads each file once for every root it is under.
    const dependencies = [...mappings].filter(([original]) => original !== source);
    const [sha256, ...dependencyDigests] = await readTaskInputDigests([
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

/**
 * Retain a large installed tree: cloned whole where its volume can, with its digest kept in
 * `memoFile`, else copied like any input. Small inputs copy faster than the clone starts.
 */
export async function retainInstalledTree(
  source: string,
  destination: string,
  excluded: readonly string[],
  memoFile: string,
): Promise<TaskRetainedInput> {
  source = fs.realpathSync(source);
  const staging = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'farmslot-task-pin-')));
  try {
    const copy = path.join(staging, 'input');
    const sha256 = await cloneInputTree(
      source,
      copy,
      (file) => neverRetained(path.basename(file)) || excluded.some((root) => within(root, file)),
      async (root) => (await readTaskInputDigests([root]))[0]!,
      memoFile,
    );
    if (sha256) {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      moveStagedInput(copy, destination);
      return { source, path: destination, sha256 };
    }
  } finally {
    removeTaskPinTreeSync(staging);
  }
  return retainTaskInput(source, destination, excluded);
}
