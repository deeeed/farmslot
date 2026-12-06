import { existsSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
);

function loadTypeScript() {
  for (const pkgPath of ['package.json', 'apps/command-center/package.json']) {
    try {
      return createRequire(path.join(DEFAULT_REPO_ROOT, pkgPath))('typescript');
    } catch {
      // try next workspace resolution root
    }
  }
  throw new Error('Unable to resolve workspace typescript package.');
}

export const ts = loadTypeScript();

export const IGNORED_SEGMENTS = new Set([
  'node_modules',
  'dist',
  'coverage',
  'generated',
  'build',
  '__tests__',
]);
export const SOURCE_EXT_PATTERN = /\.(?:[cm]?[jt]s|[jt]sx)$/;
export const IGNORED_TEST_FILE_PATTERN =
  /(?:^|\/)(?:[^/]+\.(?:(?:test|spec|live|test-support|fixture)\.[cm]?[jt]sx?|d\.[cm]?ts)|(?:test-utils|test-helpers)\.[cm]?[jt]sx?)$/;

export function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function discoverProductionRoots(repoRoot = DEFAULT_REPO_ROOT) {
  const roots = new Set();
  for (const group of ['packages', 'services', 'apps']) {
    const groupDir = path.join(repoRoot, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const srcRel = `${group}/${entry.name}/src`;
      if (existsSync(path.join(repoRoot, srcRel))) roots.add(srcRel);
    }
  }
  const commandCenterUiSrc = 'apps/command-center/ui/src';
  if (existsSync(path.join(repoRoot, commandCenterUiSrc))) roots.add(commandCenterUiSrc);
  return [...roots].sort(compareStrings);
}

export function scriptKindFor(file) {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (file.endsWith('.jsx')) return ts.ScriptKind.JSX;
  return /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
}

export function stringArg(argv, name) {
  const idx = argv.indexOf(`--${name}`);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

export function numberArg(argv, name, fallback) {
  const raw = stringArg(argv, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

export function walkSourceFiles(
  dir,
  repoRoot = DEFAULT_REPO_ROOT,
  {
    extPattern = SOURCE_EXT_PATTERN,
    ignoredFilePattern = IGNORED_TEST_FILE_PATTERN,
    ignoredRelativePrefixes = [],
  } = {},
) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(repoRoot, full).split(path.sep).join('/');
    if (entry.isDirectory()) {
      if (
        IGNORED_SEGMENTS.has(entry.name) ||
        ignoredRelativePrefixes.some((prefix) => `${rel}/`.startsWith(prefix))
      ) {
        continue;
      }
      out.push(
        ...walkSourceFiles(full, repoRoot, {
          extPattern,
          ignoredFilePattern,
          ignoredRelativePrefixes,
        }),
      );
      continue;
    }
    if (!entry.isFile() || !extPattern.test(entry.name)) continue;
    if (ignoredFilePattern.test(rel)) continue;
    if (ignoredRelativePrefixes.some((prefix) => rel.startsWith(prefix))) continue;
    out.push(rel);
  }
  return out;
}
