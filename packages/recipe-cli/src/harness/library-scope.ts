// Which of a project's declared recipe libraries one command uses.
import { isRecord, libraryAppliesToDomain, type ProjectRecipeLibrary } from '@farmslot/protocol';

import type { TaskProjectSelection } from './project-helpers.js';
import type { ProjectRecipeHostOptions } from './project-host.js';

export function isSelectedLibrary(name: string, selected?: readonly string[]): boolean {
  return !selected || selected.includes(name);
}

/** The declared libraries the active domain and the caller's selection admit. */
export function applicableLibraries(
  declared: readonly ProjectRecipeLibrary[] | undefined,
  overrides: readonly { name: string }[],
  activeDomain: string | undefined,
  { recipeLibraries }: { recipeLibraries?: readonly string[] },
): ProjectRecipeLibrary[] {
  return (declared ?? []).filter((entry) => {
    if (!isSelectedLibrary(entry.name, recipeLibraries)) return false;
    if (libraryAppliesToDomain(entry, activeDomain)) return true;
    const declaredDomains = entry.domains?.join(', ') ?? '';
    process.stderr.write(
      overrides.some((library) => library.name === entry.name)
        ? `[recipe] warning: library "${entry.name}" is scoped to domain(s) [${declaredDomains}] (active domain: ${activeDomain ?? 'none'}); skipping project entry while keeping explicit --library override.\n`
        : `[recipe] skipping library "${entry.name}" (scoped to domain(s) [${declaredDomains}], active domain: ${activeDomain ?? 'none'}).\n`,
    );
    return false;
  });
}

/**
 * A task bound to a selection runs its pinned libraries only: the environment's
 * RECIPE_LIBRARY_PATH and the personal library cannot add to them.
 */
export function boundLibraryOptions(
  { recipeLibraries }: Pick<TaskProjectSelection, 'recipeLibraries'>,
  options: Pick<ProjectRecipeHostOptions, 'load'>,
): Pick<ProjectRecipeHostOptions, 'load' | 'recipeLibraries'> {
  if (!recipeLibraries) return {};
  const env = { ...(options.load?.env ?? process.env), RECIPE_LIBRARY_PATH: '' };
  return { recipeLibraries, load: { ...options.load, env } };
}

/** The library fields of a retained task selection. */
export function parseBoundLibraries(
  value: Record<string, unknown>,
): Pick<TaskProjectSelection, 'libraryOwners' | 'recipeLibraries'> {
  const libraryOwners: Record<string, string> = {};
  if (value.libraryOwners !== undefined) {
    if (!isRecord(value.libraryOwners)) throw new Error('Invalid retained library owners.');
    for (const [name, owner] of Object.entries(value.libraryOwners)) {
      if (typeof owner !== 'string') throw new Error('Invalid retained library owner.');
      libraryOwners[name] = owner;
    }
  }
  const { recipeLibraries } = value;
  if (recipeLibraries === undefined) return { libraryOwners };
  if (!Array.isArray(recipeLibraries) || !recipeLibraries.every((name) => typeof name === 'string'))
    throw new Error('Invalid retained library selection.');
  return { libraryOwners, recipeLibraries };
}

/**
 * What a binding records of a selection: its names, and the commit of each source, which the
 * task's pinned copies no longer have.
 */
export function recordedSelection(
  recipeLibraries: readonly string[] | undefined,
  libraries: readonly { name: string; head: string | null }[],
) {
  if (!recipeLibraries) return {};
  return {
    recipeLibraries,
    libraryHeads: Object.fromEntries(libraries.map(({ name, head }) => [name, head])),
  };
}
