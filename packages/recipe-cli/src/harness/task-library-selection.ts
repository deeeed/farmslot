import {
  retainedPathFor,
  retainedSourceFor,
  type TaskExecutionProvenance,
  type TaskRecipeBindingIdentity,
} from '@farmslot/agent-runtime';

import { isPathWithin } from './paths.js';

type RetainedLibrary = TaskRecipeBindingIdentity['libraries'][number];

export function retainedPinnedPath(receipt: TaskExecutionProvenance, file: string): string {
  // A selection pinned at task init already names the retained copy.
  if (isPathWithin(receipt.pin, file)) return file;
  const copy = retainedPathFor(receipt.retainedInputs, file);
  if (!copy) throw new Error(`Task input was not retained: ${file}`);
  return copy;
}

export function createTaskLibraryResolver(params: {
  receipt: TaskExecutionProvenance;
  selected: TaskRecipeBindingIdentity;
  providerRoot: string;
  declaredLibraries?: readonly { name: string }[];
  bundledLibrary?: string;
  libraryOwners?: Record<string, string>;
  retainProviderFile: (file: string) => string;
}) {
  const declared = new Set((params.declaredLibraries ?? []).map((entry) => entry.name));
  const owned = params.libraryOwners ?? {};
  const isBundled = (library: RetainedLibrary): boolean => {
    if (!library.path) return false;
    if (params.bundledLibrary !== undefined) return library.name === params.bundledLibrary;
    return (
      isPathWithin(params.providerRoot, library.path) &&
      !Object.hasOwn(owned, library.name) &&
      !declared.has(library.name)
    );
  };
  const resolveLibraryPath = (library: RetainedLibrary, file: string): string =>
    isBundled(library) ? params.retainProviderFile(file) : retainedPinnedPath(params.receipt, file);
  const matchesRequested = (
    library: RetainedLibrary,
    file: string,
    requestedRoot: string,
  ): boolean => {
    const resolved = resolveLibraryPath(library, file);
    const source = retainedSourceFor(params.receipt.retainedInputs, file) ?? file;
    return (
      requestedRoot === file ||
      requestedRoot === resolved ||
      requestedRoot === params.retainProviderFile(file) ||
      requestedRoot === source
    );
  };
  const recipeLibraries = () =>
    params.selected.libraries
      .filter((library) => !isBundled(library))
      .map((library) => {
        if (!library.path) throw new Error(`Missing retained library path for ${library.name}.`);
        return {
          name: library.name,
          owner: params.libraryOwners?.[library.name] ?? params.selected.project,
          source: retainedPinnedPath(params.receipt, library.path),
        };
      });
  return { resolveLibraryPath, matchesRequested, recipeLibraries };
}
