import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import type { RunBundleEntryMeta } from '@farmslot/protocol';

import { sha256File } from './hashing.js';
import { assertSafeBundleRelativePath } from './safe-paths.js';

const SKIP_DIR_NAMES = new Set(['node_modules', '.git', '.ssh', 'secrets']);
const SENSITIVE_FILE_NAMES = new Set([
  '.env',
  '.env.local',
  '.env.production',
  '.npmrc',
  'credentials.json',
  'secrets.json',
]);
const SENSITIVE_FILE_SUFFIXES = ['.pem', '.key', '.p12', '.pfx'];

export const RESULT_PACKAGE_FILENAMES = [
  'reference.result-package.json',
  'candidate.result-package.json',
  'experiment-manifest.json',
];

export function isRunBundleMedia(file: string): boolean {
  return /\.(?:png|jpe?g|gif|webp|mp4|mov|webm|m4v|mp3|m4a|wav)$/iu.test(file);
}

export function shouldSkipBundleFilesystemEntry(name: string, isDirectory: boolean): boolean {
  if (isDirectory) return SKIP_DIR_NAMES.has(name);
  if (SENSITIVE_FILE_NAMES.has(name)) return true;
  const lower = name.toLowerCase();
  if (SENSITIVE_FILE_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return true;
  if (lower.includes('credential') || lower.includes('secret') || lower.includes('token')) {
    return true;
  }
  return false;
}

/** A media file's name describes what it shows (evidence-ac3-token-format.png), not a secret. */
export function shouldSkipBundleFile(name: string): boolean {
  return shouldSkipBundleFilesystemEntry(name, false) && !isRunBundleMedia(name);
}

export function copyDirectoryRecursive(sourceDir: string, destDir: string): void {
  if (!existsSync(sourceDir)) return;
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(sourceDir)) {
    if (shouldSkipBundleFile(entry)) continue;
    const sourcePath = path.join(sourceDir, entry);
    const destPath = path.join(destDir, entry);
    const stats = statSync(sourcePath);
    if (stats.isDirectory()) {
      if (
        shouldSkipBundleFilesystemEntry(entry, false) ||
        shouldSkipBundleFilesystemEntry(entry, true)
      )
        continue;
      copyDirectoryRecursive(sourcePath, destPath);
      continue;
    }
    if (!stats.isFile()) continue;
    mkdirSync(path.dirname(destPath), { recursive: true });
    cpSync(sourcePath, destPath);
  }
}

/** Register every file under a bundle subtree in manifest.entries for hash verification on import. */
export function registerDirectoryEntries(
  bundleDir: string,
  relativeDir: string,
  entries: Record<string, RunBundleEntryMeta>,
): void {
  const bundleRoot = path.resolve(bundleDir);
  const sourceRoot = path.join(bundleRoot, relativeDir);
  if (!existsSync(sourceRoot)) return;

  const walk = (currentDir: string): void => {
    for (const entry of readdirSync(currentDir)) {
      const sourcePath = path.join(currentDir, entry);
      const stats = statSync(sourcePath);
      if (stats.isDirectory()) {
        if (shouldSkipBundleFilesystemEntry(entry, true)) continue;
        walk(sourcePath);
        continue;
      }
      if (shouldSkipBundleFile(entry)) continue;
      if (!stats.isFile()) continue;
      const relative = path.relative(bundleRoot, sourcePath).replace(/\\/g, '/');
      assertSafeBundleRelativePath(relative);
      entries[relative] = {
        sha256: sha256File(sourcePath),
        bytes: stats.size,
        path: relative,
      };
    }
  };
  walk(sourceRoot);
}
