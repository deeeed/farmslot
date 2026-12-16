import type { ExecutionTemplateSourceRoot } from './execution-templates.js';

/** Executable source is trusted by operator configuration, never by discovery. */
export interface ProjectRecipeProvider {
  module: string;
  root?: ExecutionTemplateSourceRoot;
  export?: string;
  package?: string;
  /** Other package names that publish the same provider, accepted in place of `package`. */
  packageAliases?: string[];
  /** Minimum commit; descendants pass unless `exactRevision` (or `RECIPE_EXACT_REVISION=1`). */
  revision?: string;
  exactRevision?: boolean;
}

export interface ProjectRecipeLibrary {
  name: string;
  source: string | ExecutionTemplateSourceRoot;
  owner: string;
  /** Minimum commit; descendants pass unless `exactRevision` (or `RECIPE_EXACT_REVISION=1`). */
  revision?: string;
  exactRevision?: boolean;
  domains?: string[];
  repo?: string;
  knowledge_path?: string;
}

/** Reject a malformed `revision`/`exactRevision` on a provider or library entry. */
export function assertRevisionPin(
  entry: Record<string, unknown>,
  field: string,
  fail: (field: string) => never,
): void {
  if (
    entry.revision !== undefined &&
    (typeof entry.revision !== 'string' || entry.revision.trim().length === 0)
  )
    fail(`${field}.revision`);
  if (entry.exactRevision !== undefined && typeof entry.exactRevision !== 'boolean')
    fail(`${field}.exactRevision`);
}

/** Reject a malformed `export`, `package` or `packageAliases` on a provider entry. */
export function assertProviderPackages(
  provider: Record<string, unknown>,
  fail: (field: string) => never,
): void {
  const named = (entry: unknown) => typeof entry === 'string' && entry.trim().length > 0;
  for (const field of ['export', 'package'])
    if (provider[field] !== undefined && !named(provider[field])) fail(`provider.${field}`);
  const aliases = provider.packageAliases;
  if (
    aliases !== undefined &&
    (!Array.isArray(aliases) ||
      !aliases.every(named) ||
      new Set(aliases).size !== aliases.length ||
      provider.package === undefined)
  )
    fail('provider.packageAliases');
}
