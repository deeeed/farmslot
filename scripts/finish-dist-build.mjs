#!/usr/bin/env node
// finish-dist-build: the last step of a workspace package's own build script,
//   rm -rf dist && tsc --project tsconfig.build.json && node ../../scripts/finish-dist-build.mjs [--assets]
// run from the package directory. --assets copies its non-TypeScript runtime files into dist/
// (copyDistAssets). It then records dist/.build-hash, the receipt build-dist-atomic writes for an
// atomic build of the same package, so a direct build is recognized as current by every reader
// (the CLI's compiled-runtime checks, build-dist-atomic's incremental skip).
// A direct build writes dist/ in place: use build-dist-atomic in a checkout something runs from.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BUILD_HASH_FILE,
  copyDistAssets,
  inputHash,
  workspacePackages,
} from './build-dist-atomic.mjs';

/** Finish the build of the workspace package in `packageDir`; returns the recorded hash. */
export function finishDistBuild(packageDir, { assets = false } = {}) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { name } = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
  const dist = path.join(packageDir, 'dist');
  if (!fs.existsSync(dist)) throw new Error(`finish-dist-build: ${name} has no dist/ to finish`);
  if (assets) copyDistAssets(packageDir);
  const hash = inputHash(repoRoot, name, workspacePackages(repoRoot));
  fs.writeFileSync(path.join(dist, BUILD_HASH_FILE), `${hash}\n`);
  return hash;
}

// Run as a script only. Imported (by the CLI, by tests), argv[1] can be anything, even a flag.
const script = process.argv[1];
if (script && fs.existsSync(script) && fs.realpathSync(script) === fileURLToPath(import.meta.url)) {
  finishDistBuild(process.cwd(), { assets: process.argv.includes('--assets') });
}
