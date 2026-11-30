// prod-runtime.ts — the compiled ("prod") gateway and node: which entry runs, and whether the
// built output (services/*/dist, apps/command-center/ui/dist) matches the checkout's sources.
// A compiled entry is plain `node <dist>/index.js`: no TSX loader and no source watching.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
  BUILD_HASH_FILE,
  buildOrder,
  distMatches,
  inputHash,
  workspacePackages,
} from '../../../scripts/build-dist-atomic.mjs';

export type ProdService = 'gateway' | 'node';
export type BuildState = 'current' | 'stale' | 'missing';

export const SERVICE_PACKAGES: Record<ProdService, string> = {
  gateway: '@farmslot/gateway',
  node: '@farmslot/node',
};

export interface ServiceEntry {
  /** True when the entry is the compiled dist/index.js run by plain node. */
  compiled: boolean;
  command: string;
  args: string[];
  /** The script path the process runs, as it appears in its command line. */
  entry: string;
}

export const compiledEntryPath = (root: string, service: ProdService): string =>
  join(root, 'services', service, 'dist', 'index.js');

export const sourceEntryPath = (root: string, service: ProdService): string =>
  join(root, 'services', service, 'src', 'index.ts');

/**
 * Whether a service's dist/ is present and built from the checkout's current sources: its build
 * receipt (dist/.build-hash, written by build-dist-atomic and by the package's own build script)
 * matches its inputs, which include every workspace package it builds against. Each of those
 * packages has a dist/; one that records a receipt must match it too (packages whose own build
 * script records none are judged by presence).
 */
export function serviceBuildState(root: string, service: ProdService): BuildState {
  if (!existsSync(compiledEntryPath(root, service))) return 'missing';
  const byName = workspacePackages(root);
  const memo = new Map<string, string>();
  for (const name of buildOrder([SERVICE_PACKAGES[service]], byName)) {
    const dir = byName.get(name)?.dir;
    if (!dir) return 'stale';
    const receipt = existsSync(join(dir, 'dist', BUILD_HASH_FILE));
    const own = name === SERVICE_PACKAGES[service];
    if (
      !existsSync(join(dir, 'dist')) ||
      ((own || receipt) && !distMatches(dir, inputHash(root, name, byName, memo)))
    )
      return 'stale';
  }
  return 'current';
}

/**
 * The compiled entry when its dist/ is current, otherwise the TSX source entry. A stale build
 * would run code the checkout no longer has, so it never wins over the sources.
 */
export function serviceEntry(root: string, service: ProdService): ServiceEntry {
  if (serviceBuildState(root, service) === 'current') {
    const entry = compiledEntryPath(root, service);
    return { compiled: true, command: process.execPath, args: [entry], entry };
  }
  const entry = sourceEntryPath(root, service);
  return {
    compiled: false,
    command: join(root, 'node_modules', '.bin', 'tsx'),
    args: [entry],
    entry,
  };
}

export const uiDistIndex = (root: string): string =>
  join(root, 'apps', 'command-center', 'ui', 'dist', 'index.html');

/** Newest modification time of a file, or among the files under a directory, skipping build output, deps and caches. */
function newestMtime(dir: string): number {
  if (statSync(dir).isFile()) return statSync(dir).mtimeMs;
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.'))
      continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestMtime(path));
    else if (entry.isFile()) newest = Math.max(newest, statSync(path).mtimeMs);
  }
  return newest;
}

/** The names in a package manifest's `dependencies`. */
function dependencyNames(manifest: unknown): string[] {
  if (typeof manifest !== 'object' || manifest === null || !('dependencies' in manifest)) return [];
  const deps = manifest.dependencies;
  return typeof deps === 'object' && deps !== null ? Object.keys(deps) : [];
}

/** The workspace packages among `names` and those they depend on, transitively. */
function workspaceClosure(names: string[], byName: ReturnType<typeof workspacePackages>): string[] {
  const seen = new Set<string>();
  const queue = [...names];
  for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
    const entry = byName.get(name);
    if (!entry || seen.has(name)) continue;
    seen.add(name);
    queue.push(...dependencyNames(entry.pkg));
  }
  return [...seen];
}

/**
 * Whether the built Command Center UI exists and is newer than every file Vite builds it from:
 * the UI workspace, and the sources of the workspace packages it depends on (its Vite config
 * aliases protocol, theme, local-store, review-dispatch, adapter-sdk and recipe-runner to src/).
 */
export function uiBuildState(root: string): BuildState {
  const index = uiDistIndex(root);
  if (!existsSync(index)) return 'missing';
  const ui = join(root, 'apps', 'command-center', 'ui');
  const uiPackage: unknown = JSON.parse(readFileSync(join(ui, 'package.json'), 'utf8'));
  const byName = workspacePackages(root);
  const inputs = [ui];
  for (const name of workspaceClosure(dependencyNames(uiPackage), byName)) {
    const dir = byName.get(name)?.dir;
    if (!dir) continue;
    inputs.push(join(dir, 'package.json'));
    if (existsSync(join(dir, 'src'))) inputs.push(join(dir, 'src'));
  }
  const built = statSync(index).mtimeMs;
  return inputs.some((input) => newestMtime(input) > built) ? 'stale' : 'current';
}
