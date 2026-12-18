#!/usr/bin/env node
// finish-dist-build: the last step of a workspace package's own build script,
//   rm -rf dist && tsc --project tsconfig.build.json && node ../../scripts/finish-dist-build.mjs [--assets]
// run from the package directory. --assets copies its non-TypeScript runtime files into dist/
// (copyDistAssets). It then records dist/.build-hash, the receipt build-dist-atomic writes for an
// atomic build of the same package, so a direct build is recognized as current by every reader
// (the CLI's compiled-runtime checks, build-dist-atomic's incremental skip), and beside it the
// dist/.build-meta.json provenance in a git checkout. It records none when a package it builds
// against is not current itself.
// A direct build writes dist/ in place: use build-dist-atomic in a checkout something runs from.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BUILD_HASH_FILE,
  buildOrder,
  copyDistAssets,
  inputHash,
  staleDists,
  workspacePackages,
} from './build-dist-atomic.mjs';
import { buildMeta, writeBuildMeta } from './build-meta.mjs';

/**
 * Finish the build of the workspace package in `packageDir`; returns the recorded hash, or null
 * when no receipt is recorded. A direct build compiles against whatever its workspace
 * dependencies' dist/ holds, so the receipt is recorded only when every one of them is present
 * and built from its current sources. Otherwise none is (an old one is removed): the package
 * stays stale and build-dist-atomic rebuilds it after its dependencies.
 */
export function finishDistBuild(packageDir, { assets = false } = {}) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { name } = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
  const dist = path.join(packageDir, 'dist');
  if (!fs.existsSync(dist)) throw new Error(`finish-dist-build: ${name} has no dist/ to finish`);
  if (assets) copyDistAssets(packageDir);
  const byName = workspacePackages(repoRoot);
  const deps = buildOrder([name], byName).filter((dep) => dep !== name);
  const stale = new Set(staleDists(repoRoot, deps));
  const behind = deps.filter(
    (dep) => stale.has(dep) || !fs.existsSync(path.join(byName.get(dep).dir, 'dist')),
  );
  const receipt = path.join(dist, BUILD_HASH_FILE);
  if (behind.length > 0) {
    fs.rmSync(receipt, { force: true });
    writeBuildMeta(dist, null);
    console.warn(
      `finish-dist-build: ${name} was compiled against ${behind.join(', ')}, whose dist/ is not ` +
        `built from current sources; no build receipt recorded. Build it with: ` +
        `node scripts/build-dist-atomic.mjs ${repoRoot} ${name}`,
    );
    return null;
  }
  const hash = inputHash(repoRoot, name, byName);
  fs.writeFileSync(receipt, `${hash}\n`);
  writeBuildMeta(dist, buildMeta(repoRoot));
  return hash;
}

// Run as a script only. Imported (by the CLI, by tests), argv[1] can be anything, even a flag.
const script = process.argv[1];
if (script && fs.existsSync(script) && fs.realpathSync(script) === fileURLToPath(import.meta.url)) {
  finishDistBuild(process.cwd(), { assets: process.argv.includes('--assets') });
}
