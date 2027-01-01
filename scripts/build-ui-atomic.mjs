#!/usr/bin/env node
// build-ui-atomic: rebuild the Command Center UI the gateway serves (apps/command-center/ui/dist)
// without a moment where it is missing. A plain `vite build` empties dist/ first, so for the whole
// build the gateway answers every page with 404. Here Vite builds into a sibling
// `.dist-build-<stamp>/`, which is then switched in as dist/ in one step, as build-dist-atomic does
// for the workspace packages. A failed build leaves dist/ as it was.
//
// Usage: node scripts/build-ui-atomic.mjs [--force] [<repoRoot>]
// Incremental: a dist/ whose .build-hash matches the UI's inputs is not rebuilt (unless --force).
// The inputs are the UI workspace, the sources of every workspace package it depends on (Vite
// aliases them to src/) and yarn.lock for the installed third-party packages.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildNodeOptions } from './lib/node-heap-options.mjs';
import {
  BUILD_HASH_FILE,
  buildDistAtomic,
  distMatches,
  inputFiles,
  pruneStale,
  switchDist,
  withPublishLock,
  workspacePackages,
} from './build-dist-atomic.mjs';
import { restampDist, stampDist } from './build-meta.mjs';

const NAME = '@farmslot/command-center-ui';
// vite.config.ts itself loads this package from its dist/; the app's own imports go to src/.
const CONFIG_PACKAGE = '@farmslot/protocol';
const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uiDir = (repoRoot) => path.join(repoRoot, 'apps', 'command-center', 'ui');

/** Every file under `dir`, skipping build output, dependencies and dot entries except `.env*`. */
function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const { name } = entry;
    if (name === 'node_modules' || name === 'dist') return [];
    if (name.startsWith('.') && !name.startsWith('.env')) return [];
    const file = path.join(dir, name);
    if (entry.isDirectory()) return sourceFiles(file);
    return entry.isFile() ? [file] : [];
  });
}

/** The workspace packages the UI depends on, transitively. */
function workspaceClosure(manifest, byName) {
  const found = new Map();
  const queue = Object.keys(manifest.dependencies ?? {});
  for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
    const entry = byName.get(name);
    if (!entry || found.has(name)) continue;
    found.set(name, entry.dir);
    queue.push(...Object.keys(entry.pkg.dependencies ?? {}));
  }
  return [...found.values()];
}

/** The files the UI is built from, sorted. */
function uiInputFiles(repoRoot) {
  const ui = uiDir(repoRoot);
  const manifest = JSON.parse(fs.readFileSync(path.join(ui, 'package.json'), 'utf8'));
  const lock = path.join(repoRoot, 'yarn.lock');
  const files = new Set([
    ...sourceFiles(ui),
    // Adds the configs its tsconfig extends, which Vite's TypeScript transform reads.
    ...inputFiles(ui),
    ...workspaceClosure(manifest, workspacePackages(repoRoot)).flatMap(inputFiles),
    ...(fs.existsSync(lock) ? [lock] : []),
  ]);
  return [...files].sort();
}

/** Deterministic hash of the UI's inputs: paths relative to the checkout, and contents. */
export function uiInputHash(repoRoot, files = uiInputFiles(repoRoot)) {
  const hash = createHash('sha256').update(`${NAME}\0`);
  for (const file of files) {
    hash.update(`${path.relative(repoRoot, file)}\0`);
    hash.update(fs.readFileSync(file));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/**
 * Whether the built UI exists and matches the checkout's sources: by its receipt, or, for a plain
 * `vite build`, which records none, by being newer than every input.
 */
export function uiBuildState(repoRoot) {
  const ui = uiDir(repoRoot);
  const index = path.join(ui, 'dist', 'index.html');
  if (!fs.existsSync(index)) return 'missing';
  const files = uiInputFiles(repoRoot);
  if (fs.existsSync(path.join(ui, 'dist', BUILD_HASH_FILE)))
    return distMatches(ui, uiInputHash(repoRoot, files)) ? 'current' : 'stale';
  const built = fs.statSync(index).mtimeMs;
  return files.some((file) => fs.statSync(file).mtimeMs > built) ? 'stale' : 'current';
}

function viteBuild(ui, outDir) {
  const manifest = createRequire(path.join(ui, 'package.json')).resolve('vite/package.json');
  const { bin } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const vite = path.join(path.dirname(manifest), typeof bin === 'string' ? bin : bin.vite);
  // No setting of the calling shell reaches the bundle (a hosted build's base path, VITE_* values,
  // a variable an .env file expands), so the receipt covers all that does. Set VITE_* values in the
  // UI's .env files, which are inputs.
  const env = {
    ...Object.fromEntries(
      ['PATH', 'HOME', 'TMPDIR', 'TERM', 'CI'].flatMap((name) =>
        process.env[name] === undefined ? [] : [[name, process.env[name]]],
      ),
    ),
    // Upgrade low inherited caps (for example an older update-checkout worker passing 2048 MB)
    // unless the operator explicitly overrides FARMSLOT_BUILD_MAX_OLD_SPACE_MB.
    NODE_OPTIONS: buildNodeOptions(process.env),
  };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [vite, 'build', '--outDir', outDir], {
      cwd: ui,
      env,
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });
}

/** Build the UI if it is missing or stale, or always with `force`; returns whether it was built. */
export async function buildUiAtomic(repoRoot, { force = false, log = console.log } = {}) {
  const ui = uiDir(repoRoot);
  const hash = uiInputHash(repoRoot);
  const inputsCurrent = () => uiInputHash(repoRoot) === hash;
  // A build without a receipt cannot show which sources or base path it came from: rebuild it.
  if (!force && fs.existsSync(path.join(ui, 'dist', 'index.html')) && distMatches(ui, hash)) {
    log(`[build-ui-atomic] ${NAME}: dist/ is current, not rebuilt`);
    await withPublishLock(ui, NAME, () => restampDist(repoRoot, ui, hash, inputsCurrent));
    return false;
  }
  if (workspacePackages(repoRoot).has(CONFIG_PACKAGE))
    await buildDistAtomic(repoRoot, [CONFIG_PACKAGE], log);
  pruneStale(ui);
  const buildName = `.dist-build-${Date.now()}-${process.pid}`;
  const staged = path.join(ui, buildName);
  log(`[build-ui-atomic] building ${NAME} into ${buildName}...`);
  try {
    const status = await viteBuild(ui, buildName);
    if (status !== 0 || !fs.existsSync(path.join(staged, 'index.html')))
      throw new Error(`build-ui-atomic: ${NAME} build failed; its dist/ is unchanged`);
    await withPublishLock(ui, NAME, () => {
      if (!inputsCurrent())
        throw new Error(
          `build-ui-atomic: ${NAME} inputs changed while it built; its dist/ is unchanged, build again`,
        );
      // Inside the new build, so dist/, its hash and its build meta change together.
      stampDist(repoRoot, staged, hash, inputsCurrent);
      log(`[build-ui-atomic] ${NAME}: dist/ ${switchDist(ui, buildName)}`);
    });
  } finally {
    // Gone already when it was switched in.
    fs.rmSync(staged, { recursive: true, force: true });
  }
  return true;
}

// Run as a script only. Imported (by the CLI, by tests), argv[1] can be anything, even a flag.
const script = process.argv[1];
if (script && fs.existsSync(script) && fs.realpathSync(script) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const [repoRoot = DEFAULT_ROOT, ...extra] = args.filter((arg) => arg !== '--force');
  if (extra.length > 0 || repoRoot.startsWith('-')) {
    console.error('usage: build-ui-atomic.mjs [--force] [<repoRoot>]');
    process.exit(2);
  }
  try {
    await buildUiAtomic(path.resolve(repoRoot), { force });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
