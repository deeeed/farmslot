import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function resolvePackageJson(depName, fromPkgPath) {
  const parts = depName.split('/');
  let dir = dirname(fromPkgPath);
  while (true) {
    const candidate = join(dir, 'node_modules', ...parts, 'package.json');
    if (existsSync(candidate)) {
      return realpathSync(candidate);
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'test', 'tests', '__tests__', 'coverage']);
const SKIP_FILES = new Set(['.DS_Store', '.npmignore', '.eslintrc', 'eslint.config.mjs']);

function shouldCopyEntry(pkgRoot, sourcePath) {
  if (sourcePath === pkgRoot) return true;
  const rel = relative(pkgRoot, sourcePath);
  const parts = rel.split(/[/\\]/);
  const name = basename(sourcePath);
  if (parts.some((part) => SKIP_DIRS.has(part))) return false;
  if (SKIP_FILES.has(name)) return false;
  if (
    name.endsWith('.map') ||
    name.endsWith('.d.ts') ||
    name.endsWith('.d.mts') ||
    name.endsWith('.d.cts')
  ) {
    return false;
  }
  if (/\.test\.[cm]?[jt]sx?$/.test(name) || /\.spec\.[cm]?[jt]sx?$/.test(name)) {
    return false;
  }
  // Workspace packages ship compiled JS in dist/; do not copy TypeScript sources.
  if (parts[0] === 'src' && existsSync(join(pkgRoot, 'dist'))) {
    return false;
  }
  return true;
}

/**
 * Resolve and stage only the desktop app's production dependency closure into
 * `staged-deps/` so electron-builder never scans unrelated monorepo workspaces
 * (such as `apps/companion/ios/Pods`).
 */
export function stageRuntimeDeps(appDir) {
  const resolvedAppDir = resolve(appDir);
  const rootPkgPath = join(resolvedAppDir, 'package.json');
  const rootPkg = JSON.parse(readFileSync(rootPkgPath, 'utf8'));
  const stagingRoot = join(resolvedAppDir, 'staged-deps');

  rmSync(stagingRoot, { recursive: true, force: true });
  mkdirSync(stagingRoot, { recursive: true });

  const visited = new Map();
  const queue = [];

  for (const depName of Object.keys(rootPkg.dependencies ?? {})) {
    queue.push({ depName, fromPkgPath: rootPkgPath, optional: false });
  }

  while (queue.length > 0) {
    const { depName, fromPkgPath, optional } = queue.shift();
    if (visited.has(depName)) continue;

    const depPkgPath = resolvePackageJson(depName, fromPkgPath);
    if (!depPkgPath) {
      if (optional) continue;
      throw new Error(`Could not resolve runtime dependency "${depName}" from ${fromPkgPath}`);
    }

    const depDir = dirname(depPkgPath);
    const depPkg = JSON.parse(readFileSync(depPkgPath, 'utf8'));
    visited.set(depName, depDir);

    const destDir = join(stagingRoot, ...depName.split('/'));
    mkdirSync(dirname(destDir), { recursive: true });
    cpSync(depDir, destDir, {
      recursive: true,
      dereference: true,
      filter: (src) => shouldCopyEntry(depDir, src),
    });

    for (const childDep of Object.keys(depPkg.dependencies ?? {})) {
      queue.push({ depName: childDep, fromPkgPath: depPkgPath, optional: false });
    }
    for (const childDep of Object.keys(depPkg.optionalDependencies ?? {})) {
      queue.push({ depName: childDep, fromPkgPath: depPkgPath, optional: true });
    }
  }

  return {
    stagingRoot,
    packages: [...visited.keys()].sort(),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const appDir = process.argv[2]
    ? resolve(process.argv[2])
    : resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const result = stageRuntimeDeps(appDir);
  console.log(
    `Staged ${result.packages.length} runtime packages into ${result.stagingRoot}: ${result.packages.join(', ')}`,
  );
}
