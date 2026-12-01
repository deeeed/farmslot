#!/usr/bin/env node
// refresh-dev-dist: incrementally and atomically rebuild stale workspace library
// packages (`packages/*` with a `scripts.build`) required by the dev/sandbox stack
// (`services/gateway`, `services/node`, `apps/command-center/ui`, `@farmslot/credential-store`,
// and `@farmslot/recipe-runner`). Service packages (`services/*`) are intentionally excluded
// because dev/sandbox stacks execute them directly from TypeScript source via `tsx` and older
// refs may not define service `build` scripts.
//
// Usage: node scripts/refresh-dev-dist.mjs [--force] <repoRoot> [extraPackage...]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildDistAtomic, workspacePackages } from './build-dist-atomic.mjs';

const CONSUMER_MANIFESTS = [
  'services/gateway/package.json',
  'services/node/package.json',
  'apps/command-center/ui/package.json',
];

const DEFAULT_LIBRARY_TARGETS = ['@farmslot/credential-store', '@farmslot/recipe-runner'];

function readJsonIfExists(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Resolve buildable workspace library packages under `packages/` that the dev stack
 * imports at runtime (excluding `services/*` and any package without `scripts.build`).
 */
export function resolveDevDistTargets(repoRoot, extraPackages = []) {
  const resolvedRoot = path.resolve(repoRoot);
  const byName = workspacePackages(resolvedRoot);
  const packagesPrefix = `${path.resolve(resolvedRoot, 'packages')}${path.sep}`;

  const isBuildableLibrary = (name) => {
    const entry = byName.get(name);
    if (!entry) return false;
    if (!path.resolve(entry.dir).startsWith(packagesPrefix)) return false;
    return (
      typeof entry.pkg.scripts?.build === 'string' && entry.pkg.scripts.build.trim().length > 0
    );
  };

  const candidates = new Set([...DEFAULT_LIBRARY_TARGETS, ...extraPackages]);
  for (const relativeManifest of CONSUMER_MANIFESTS) {
    const manifest = readJsonIfExists(path.join(resolvedRoot, relativeManifest));
    if (!manifest || typeof manifest !== 'object') continue;
    for (const dep of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })) {
      candidates.add(dep);
    }
  }

  return [...candidates].filter(isBuildableLibrary).sort();
}

export async function refreshDevDist(
  repoRoot,
  { extraPackages = [], log = console.log, force = false } = {},
) {
  const resolvedRoot = path.resolve(repoRoot);
  const targets = resolveDevDistTargets(resolvedRoot, extraPackages);
  if (targets.length === 0) return { targets, built: [], skipped: [] };
  const result = await buildDistAtomic(resolvedRoot, targets, log, { force });
  return { targets, ...result };
}

const script = process.argv[1];
if (script && fs.existsSync(script) && fs.realpathSync(script) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const [repoRoot, ...extraPackages] = args.filter((arg) => arg !== '--force');
  if (!repoRoot) {
    console.error('usage: refresh-dev-dist.mjs [--force] <repoRoot> [extraPackage...]');
    process.exit(2);
  }
  try {
    await refreshDevDist(repoRoot, { extraPackages, log: console.log, force });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
