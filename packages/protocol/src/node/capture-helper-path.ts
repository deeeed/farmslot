import { spawnSync } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Where a resolved capture-helper binary came from, for provenance reporting. */
export type CaptureHelperSource =
  | 'env:CAPTURE_HELPER_PATH'
  | 'env:SITEED_CAPTURE_HELPER_BIN'
  | 'workspace'
  | 'app-bundle'
  | 'npm-global'
  | 'npm-root'
  | 'PATH'
  | 'fallback';

export interface CaptureHelperPathInfo {
  path: string;
  source: CaptureHelperSource;
}

export function captureHelperPath(): string {
  return captureHelperPathInfo().path;
}

export function captureHelperPathInfo(): CaptureHelperPathInfo {
  const native = resolveNativeCaptureHelperPathInfo();
  if (native) return native;
  const onPath = commandPath('capture-helper');
  if (onPath) return { path: onPath, source: 'PATH' };
  return { path: 'capture-helper', source: 'fallback' };
}

export function resolveNativeCaptureHelperPath(): string | null {
  return resolveNativeCaptureHelperPathInfo()?.path ?? null;
}

function resolveNativeCaptureHelperPathInfo(): CaptureHelperPathInfo | null {
  const candidates: { path: string | null | undefined; source: CaptureHelperSource }[] = [
    { path: process.env.CAPTURE_HELPER_PATH, source: 'env:CAPTURE_HELPER_PATH' },
    { path: process.env.SITEED_CAPTURE_HELPER_BIN, source: 'env:SITEED_CAPTURE_HELPER_BIN' },
    ...workspaceNativeCandidates().map((path) => ({ path, source: 'workspace' as const })),
    ...appBundleNativeCandidates().map((path) => ({ path, source: 'app-bundle' as const })),
    ...npmGlobalHomeNativeCandidates().map((path) => ({ path, source: 'npm-global' as const })),
  ];

  const firstMatch = firstExecutableCandidate(candidates);
  if (firstMatch) return firstMatch;

  const npmRootMatch = firstExecutableCandidate(
    npmGlobalRootNativeCandidates().map((path) => ({ path, source: 'npm-root' as const })),
  );
  if (npmRootMatch) return npmRootMatch;

  return firstExecutableCandidate([{ path: commandPath('capture-helper'), source: 'PATH' }]);
}

function firstExecutableCandidate(
  candidates: { path: string | null | undefined; source: CaptureHelperSource }[],
): CaptureHelperPathInfo | null {
  for (const { path, source } of candidates) {
    if (!path) continue;
    const native = nativePathForWrapper(path);
    if (native && isExecutable(native)) return { path: native, source };
    if (!isWrapperShim(path) && isExecutable(path)) return { path, source };
  }
  return null;
}

function workspaceNativeCandidates(): string[] {
  const explicitRepoRoot = process.env.FARMSLOT_CAPTURE_HELPER_REPO_ROOT;
  if (explicitRepoRoot !== undefined) {
    if (!explicitRepoRoot) return [];
    return [
      join(explicitRepoRoot, 'packages/capture-helper/native/capture-helper'),
      join(explicitRepoRoot, 'node_modules/@farmslot/capture-helper/native/capture-helper'),
      join(explicitRepoRoot, 'node_modules/@siteed/capture-helper/native/capture-helper'),
    ];
  }

  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const protocolRoot = dirname(dirname(moduleDir));
  const parentDir = dirname(protocolRoot);
  const parentName = basename(parentDir);

  if (parentName === 'packages') {
    const repoRoot = dirname(parentDir);
    return [
      join(repoRoot, 'packages/capture-helper/native/capture-helper'),
      join(repoRoot, 'node_modules/@farmslot/capture-helper/native/capture-helper'),
      join(repoRoot, 'node_modules/@siteed/capture-helper/native/capture-helper'),
    ];
  }

  if (parentName === '@farmslot') {
    const candidates = [join(parentDir, 'capture-helper/native/capture-helper')];
    const grandParent = dirname(parentDir);
    if (basename(grandParent) === 'node_modules') {
      candidates.unshift(
        join(dirname(grandParent), 'packages/capture-helper/native/capture-helper'),
      );
      candidates.push(join(grandParent, '@siteed/capture-helper/native/capture-helper'));
    }
    return candidates;
  }

  return [];
}

/** The signed helper inside an installed Farmslot.app, system-wide before per-user. */
function appBundleNativeCandidates(): string[] {
  // Set to another directory, or empty to skip it, so tests do not depend on installed apps.
  const systemDir = process.env.FARMSLOT_CAPTURE_HELPER_APPLICATIONS_DIR ?? '/Applications';
  const userDir = process.env.HOME ? join(process.env.HOME, 'Applications') : '';
  return [systemDir, userDir]
    .filter(Boolean)
    .map((dir) => join(dir, 'Farmslot.app/Contents/Helpers/capture-helper'));
}

function npmGlobalHomeNativeCandidates(): string[] {
  if (!process.env.HOME) return [];
  const base = join(process.env.HOME, '.npm-global/lib/node_modules');
  return [
    join(base, '@farmslot/capture-helper/native/capture-helper'),
    join(base, '@siteed/capture-helper/native/capture-helper'),
  ];
}

function npmGlobalRootNativeCandidates(): string[] {
  const npm = commandPath('npm');
  if (!npm) return [];
  const result = spawnSync(npm, ['root', '-g'], { encoding: 'utf-8', timeout: 2_000 });
  const root = result.status === 0 ? result.stdout.trim() : '';
  if (!root) return [];
  return [
    join(root, '@farmslot/capture-helper/native/capture-helper'),
    join(root, '@siteed/capture-helper/native/capture-helper'),
  ];
}

function nativePathForWrapper(path: string): string | null {
  const real = safeRealpath(path);
  if (!real?.endsWith('/bin/capture-helper.js')) return null;
  return join(dirname(dirname(real)), 'native/capture-helper');
}

function isWrapperShim(path: string): boolean {
  if (path.endsWith('/node_modules/.bin/capture-helper')) return true;
  return safeRealpath(path)?.endsWith('/bin/capture-helper.js') ?? false;
}

function commandPath(command: string): string | null {
  const pathValue = process.env.PATH ?? '';
  for (const dir of pathValue.split(':')) {
    if (!dir) continue;
    const candidate = join(dir, command);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/** A regular file this user may execute: a mode-0644 bundled copy or a directory never matches. */
function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    // Expected for missing or non-executable candidates while probing PATH/package locations.
    return false;
  }
}

function safeRealpath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    // Expected for broken symlinks or disappearing PATH entries during best-effort probing.
    return null;
  }
}
