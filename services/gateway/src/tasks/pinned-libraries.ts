import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { retainedPathFor, type TaskRetainedInput } from '@farmslot/agent-runtime';
import { isRecord, type Run } from '@farmslot/protocol';

/**
 * The recipe libraries a bound task pinned at task init, by name: the copies in its task pin
 * that its binding names. A worker shell runs them instead of the shared checkouts they were
 * retained from, so a library rollout on the node cannot reach the run. Read from the receipt in
 * the gateway's mirror of the task (`taskDir`), whose binding identity task init verified; a task
 * bound before pinning, or not bound, pins none.
 */
export function pinnedTaskLibraries(taskDir: string): Map<string, string> {
  const libraries = new Map<string, string>();
  const file = path.join(taskDir, 'artifacts/harness-provenance.json');
  const receipt: unknown = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
  if (!isRecord(receipt) || typeof receipt.pin !== 'string') return libraries;
  const pin = receipt.pin;
  const identity = receipt.bindingIdentity;
  if (!isRecord(identity) || !Array.isArray(identity.libraries)) return libraries;
  for (const library of identity.libraries) {
    if (
      isRecord(library) &&
      typeof library.name === 'string' &&
      typeof library.path === 'string' &&
      library.path.startsWith(`${pin}${path.posix.sep}`)
    )
      libraries.set(library.name, library.path);
  }
  return libraries;
}

/** An eval trial's library selection, as its task-init request carries it. */
export interface SelectedTaskLibraries {
  names: string[];
  /** RECIPE_LIBRARY_PATH entries of the selected libraries the project declares only there. */
  path: string;
}

function isRetainedInput(value: unknown): value is TaskRetainedInput {
  return isRecord(value) && typeof value.source === 'string' && typeof value.path === 'string';
}

/** Where the task's pin keeps a bound library: its binding names that copy or its source. */
function pinnedLibraryPath(taskDir: string, library: string): string {
  const file = path.join(taskDir, 'artifacts/harness-provenance.json');
  const receipt: unknown = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
  if (isRecord(receipt) && typeof receipt.pin === 'string') {
    if (library.startsWith(`${receipt.pin}${path.posix.sep}`)) return library;
    const inputs: unknown[] = Array.isArray(receipt.retainedInputs) ? receipt.retainedInputs : [];
    const copy = retainedPathFor(inputs.filter(isRetainedInput), library);
    if (copy) return copy;
  }
  throw new Error(`The task did not pin its recipe library ${library}.`);
}

export interface BoundTaskLibraries {
  /** The provider's bundled library, by the name the binding records. */
  bundled?: string;
  libraries: Array<{ name: string; path: string; head: string | null; sourceFingerprint: string }>;
}

/**
 * Every recipe library a bound task pinned, the provider's bundled one included, read from the
 * gateway's mirror. Undefined when the task is not initialized or binds no provider.
 */
export function boundTaskLibraries(taskDir: string): BoundTaskLibraries | undefined {
  const file = path.join(taskDir, 'inputs/recipe-binding.json');
  const binding: unknown = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
  if (!isRecord(binding) || !isRecord(binding.identity)) return undefined;
  const { libraries } = binding.identity;
  // A pinned copy has no Git history, so a selection's binding records the source commits.
  const heads = isRecord(binding.libraryHeads) ? binding.libraryHeads : {};
  if (!Array.isArray(libraries)) throw new Error('The task binding records no recipe libraries.');
  return {
    ...(typeof binding.bundledLibrary === 'string' ? { bundled: binding.bundledLibrary } : {}),
    libraries: libraries.map((library: unknown) => {
      if (
        !isRecord(library) ||
        typeof library.name !== 'string' ||
        typeof library.path !== 'string' ||
        typeof library.sourceFingerprint !== 'string'
      )
        throw new Error('The task binding records an invalid recipe library.');
      const head = library.head ?? heads[library.name];
      return {
        name: library.name,
        path: pinnedLibraryPath(taskDir, library.path),
        head: typeof head === 'string' ? head : null,
        sourceFingerprint: library.sourceFingerprint,
      };
    }),
  };
}

/** The provider root a bound task recorded at task init, from the gateway's mirror of the task. */
export function boundProviderRoot(taskDir: string): string | undefined {
  const file = path.join(taskDir, 'inputs/recipe-binding.json');
  const binding: unknown = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
  const provider = isRecord(binding) ? binding.provider : undefined;
  return isRecord(provider) && typeof provider.root === 'string' ? provider.root : undefined;
}

/** A run's pinned recipe libraries, read from its mirrored task. */
export function runTaskLibraries(run: Pick<Run, 'taskFile'>): Map<string, string> | undefined {
  return run.taskFile ? pinnedTaskLibraries(path.dirname(run.taskFile)) : undefined;
}
