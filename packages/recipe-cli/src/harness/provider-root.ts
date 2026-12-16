import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import type { ProjectConfig } from '@farmslot/protocol';

import { ProjectBindingError } from './context-state.js';
import { isPathWithin } from './paths.js';

export type ProviderDeclaration = NonNullable<ProjectConfig['recipe']>['provider'];
interface ProviderEnvironment {
  env: NodeJS.ProcessEnv;
  poolEnv?: Record<string, string>;
  authorizedProviders?: readonly string[];
}

interface ProviderRootSelection {
  root: string;
  source: 'authorized-env' | 'pool';
}

/** Package names a provider root may carry: the declared package, then its aliases. */
export function providerPackageNames(declaration: ProviderDeclaration): string[] {
  return declaration.package ? [declaration.package, ...(declaration.packageAliases ?? [])] : [];
}

/** Refuse a provider package whose name is neither the declared package nor an alias. */
export function assertProviderPackageName(
  declaration: ProviderDeclaration,
  name: string | undefined,
): void {
  const allowed = providerPackageNames(declaration);
  if (name !== undefined && allowed.includes(name)) return;
  throw new ProjectBindingError(
    'PROVIDER_SOURCE_MISMATCH',
    `Module ${declaration.module} belongs to ${name}, not ${allowed.join(' or ')}.`,
    'use a module exported by the declared provider package or list its name in recipe.provider.packageAliases',
  );
}

/**
 * Specifiers to try for a package provider. A root that is itself one of the allowed packages
 * resolves its own checkout first (package self-reference), so a stale ancestor or global
 * install of the declared name cannot shadow an explicit provider root.
 */
function packageProviderSpecifiers(declaration: ProviderDeclaration, root: string): string[] {
  const declared = declaration.package!;
  const subpath =
    declaration.module === declared
      ? ''
      : declaration.module.startsWith(`${declared}/`)
        ? declaration.module.slice(declared.length)
        : undefined;
  if (subpath === undefined) return [declaration.module];
  const names = providerPackageNames(declaration);
  // Self-reference needs `exports` in the root's package.json; without it the name falls through.
  const manifest = path.join(root, 'package.json');
  const own = fs.existsSync(manifest)
    ? (JSON.parse(fs.readFileSync(manifest, 'utf8')) as { name?: unknown }).name
    : undefined;
  const ordered = typeof own === 'string' && names.includes(own) ? [own, ...names] : names;
  return [...new Set(ordered.map((name) => `${name}${subpath}`))];
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

function missingModule(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'MODULE_NOT_FOUND';
}

/**
 * Resolve the provider module from `root`. A `contained` root (a locked source materialization)
 * only accepts a module inside it, so an ancestor install can never carry the root's attested
 * commit. A candidate whose package does not export the subpath falls through to the next allowed
 * name; that error is rethrown when no candidate resolves.
 */
export function resolveProviderModule(
  declaration: ProviderDeclaration,
  root: string,
  contained = false,
): string {
  let notExported: unknown;
  try {
    if (!declaration.package) return fs.realpathSync(path.resolve(root, declaration.module));
    const require = createRequire(path.join(root, 'package.json'));
    for (const specifier of packageProviderSpecifiers(declaration, root)) {
      try {
        const file = require.resolve(specifier);
        if (!contained || isPathWithin(root, file)) return file;
      } catch (error) {
        // An unresolved or unexported candidate falls through to the next allowed package name.
        if (errorCode(error) === 'ERR_PACKAGE_PATH_NOT_EXPORTED') notExported ??= error;
        else if (!missingModule(error)) throw error;
      }
    }
  } catch (error) {
    if (!missingModule(error)) throw error;
  }
  if (notExported) throw notExported;
  throw new ProjectBindingError(
    'PROVIDER_MISSING',
    `Provider ${declaration.module} is not available.`,
    'install the configured provider or correct recipe.provider.module',
  );
}

/** Ambient values stay below pool defaults; explicit provider authority selects the given root. */
export function providerEnvironmentRoot(
  declaration: ProviderDeclaration,
  options: ProviderEnvironment,
): ProviderRootSelection | undefined {
  const variable = declaration.root?.env;
  if (!variable) return undefined;
  const supplied = options.env[variable];
  const authorized = options.authorizedProviders;
  if (
    supplied &&
    authorized?.length &&
    (authorized.includes(declaration.module) ||
      authorized.includes(resolveProviderModule(declaration, supplied)))
  )
    return { root: supplied, source: 'authorized-env' };
  const root = options.poolEnv?.[variable];
  return root === undefined ? undefined : { root, source: 'pool' };
}
