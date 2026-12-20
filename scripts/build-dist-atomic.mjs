#!/usr/bin/env node
// build-dist-atomic: rebuild workspace packages' dist/ in a live checkout without a moment where
// dist/ is missing. A plain build removes dist/ (or writes into it) while tsc runs, so a process
// importing the package mid-build fails with ERR_MODULE_NOT_FOUND. Here each package compiles into
// a sibling `.dist-build-<stamp>/`, which is then exchanged with dist/ in one rename (renamex_np
// RENAME_SWAP on macOS, renameat2 RENAME_EXCHANGE on Linux), and the previous build is removed.
// dist/ stays a real directory, so whatever reads or packs it sees no difference. Where the
// exchange is unavailable, dist/ is moved aside and the new build renamed in: a gap of two renames
// instead of a whole build. A process loading the package exactly at the switch can still pair a
// module of the old build with one of the new, as it could before.
//
// Usage: node scripts/build-dist-atomic.mjs [--force] <repoRoot> <@farmslot/package>...
// Does what `yarn workspace <package> build` does for each named package, atomically: it also
// builds the packages a build script chains (`yarn workspace <dep> build && ...`), each package
// once and after the packages it depends on. A build script that is not only chained builds, an
// optional dist/ removal, a `tsc --project <file>` and an optional final
// `node ../../scripts/finish-dist-build.mjs [--assets]` falls back to its own (non-atomic) build.
// The tsconfig must emit to dist/, as every package's does. Workspace packages live under
// packages/ and services/.
//
// Incremental: a dist/ whose .build-hash matches its inputs is not rebuilt (unless --force).
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BUILD_HASH_FILE, restampDist, stampDist } from './build-meta.mjs';

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
let builds = 0;

/** Workspace packages by name, as { dir, pkg }. A directory without a readable package.json is not one. */
export function workspacePackages(repoRoot) {
  const byName = new Map();
  for (const group of ['packages', 'services']) {
    const groupDir = path.join(repoRoot, group);
    if (!fs.existsSync(groupDir)) continue;
    for (const entry of fs.readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      let pkg;
      try {
        pkg = readJson(path.join(groupDir, entry.name, 'package.json'));
      } catch {
        continue;
      }
      byName.set(pkg.name, { dir: path.join(groupDir, entry.name), pkg });
    }
  }
  return byName;
}

export const FINISH_SCRIPT = 'finish-dist-build.mjs';
const FINISH_STEP = /^node \.\.\/\.\.\/scripts\/finish-dist-build\.mjs( --assets)?$/;

/**
 * A build script of the form
 * `[yarn workspace <dep> build && ]...[rm -rf dist && ]tsc --project <file>[ && node ../../scripts/finish-dist-build.mjs[ --assets]]`
 * as { chain: [<dep>...], tsconfig: <file>, finish: <boolean>, assets: <boolean> }, or null for
 * any other script.
 */
export function parseBuild(buildScript) {
  const steps = (buildScript ?? '').split('&&').map((step) => step.trim());
  const finish = FINISH_STEP.exec(steps.at(-1) ?? '');
  if (finish) steps.pop();
  const assets = Boolean(finish?.[1]);
  const tsc = /^tsc --project (\S+)$/.exec(steps.pop());
  if (!tsc) return null;
  const chain = [];
  for (const step of steps) {
    const dep = /^yarn workspace (\S+) build$/.exec(step);
    if (dep) chain.push(dep[1]);
    else if (step !== 'rm -rf dist') return null;
  }
  return { chain, tsconfig: tsc[1], finish: Boolean(finish), assets };
}

const compiledSource = (name) => /\.tsx?$/.test(name) && !/\.d\.[cm]ts$/.test(name);
const testOnly = (name) => /\.(test|live)\./.test(name);

/**
 * Copy a package's non-TypeScript runtime files from src/ into `outDir` (relative to the package)
 * at the same relative path, so code reading or importing them beside itself
 * (`new URL('./x.py', import.meta.url)`, `import './x.cjs'`) finds them under dist/ as under src/.
 * tsc emits only what it compiles. Test fixtures (`__fixtures__/`) and test files are not copied.
 */
export function copyDistAssets(packageDir, outDir = 'dist') {
  const src = path.join(packageDir, 'src');
  const out = path.resolve(packageDir, outDir);
  const copied = [];
  const walk = (relative) => {
    for (const entry of fs.readdirSync(path.join(src, relative), { withFileTypes: true })) {
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '__fixtures__') walk(child);
        continue;
      }
      if (!entry.isFile() || compiledSource(entry.name) || testOnly(entry.name)) continue;
      fs.mkdirSync(path.join(out, relative), { recursive: true });
      fs.copyFileSync(path.join(src, child), path.join(out, child));
      copied.push(child);
    }
  };
  if (fs.existsSync(src)) walk('');
  return copied.sort();
}

/** The workspace packages `entry` builds against: those its build chains, and its dependencies. */
function upstream(entry, byName) {
  const deps = Object.keys({ ...entry.pkg.dependencies, ...entry.pkg.peerDependencies });
  const chain = parseBuild(entry.pkg.scripts?.build)?.chain ?? [];
  return [...new Set([...chain, ...deps])].filter((dep) => byName.has(dep)).sort();
}

export { BUILD_HASH_FILE };

/** A package's own build inputs: src/, package.json, its tsconfig*.json and the configs they extend. */
export function inputFiles(dir) {
  const files = [];
  const walk = (relative) => {
    const entries = fs.readdirSync(path.join(dir, relative), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name === 'node_modules') continue;
      const child = path.join(relative, entry.name);
      const stat = fs.statSync(path.join(dir, child));
      if (stat.isDirectory()) walk(child);
      else if (stat.isFile()) files.push(path.join(dir, child));
    }
  };
  if (fs.existsSync(path.join(dir, 'src'))) walk('src');
  const configs = fs
    .readdirSync(dir)
    .filter((name) => name === 'package.json' || /^tsconfig.*\.json$/.test(name))
    .sort()
    .map((name) => path.join(dir, name));
  for (const config of configs) {
    files.push(config);
    let extended = config;
    // A relative `extends` is an input too (every package extends the shared base config).
    for (let seen = 0; seen < 10; seen += 1) {
      if (!extended.endsWith('.json')) break;
      const parent = JSON.parse(fs.readFileSync(extended, 'utf8')).extends;
      if (typeof parent !== 'string' || !parent.startsWith('.')) break;
      extended = path.resolve(path.dirname(extended), parent);
      if (!fs.existsSync(extended)) break;
      if (!files.includes(extended)) files.push(extended);
    }
  }
  return files;
}

/**
 * Deterministic hash of what a package's build reads: the checkout's TypeScript version, its input
 * files (paths relative to the checkout, and contents) and the input hashes of the workspace
 * packages it builds against.
 */
export function inputHash(repoRoot, name, byName, memo = new Map(), visiting = new Set()) {
  if (memo.has(name)) return memo.get(name);
  if (visiting.has(name)) throw new Error(`build-dist-atomic: dependency cycle at ${name}`);
  visiting.add(name);
  const entry = byName.get(name);
  // The compiler is an input too: a TypeScript upgrade changes what a build emits.
  const typescript = path.join(repoRoot, 'node_modules', 'typescript', 'package.json');
  const compiler = fs.existsSync(typescript) ? readJson(typescript).version : 'tsc';
  const hash = createHash('sha256').update(`${name}\0${compiler}\0`);
  for (const file of inputFiles(entry.dir)) {
    hash.update(`${path.relative(repoRoot, file)}\0`);
    hash.update(fs.readFileSync(file));
    hash.update('\0');
  }
  // The finish step decides which assets reach dist/, and this module copies them.
  if (parseBuild(entry.pkg.scripts?.build)?.finish)
    for (const tool of [FINISH_SCRIPT, 'build-dist-atomic.mjs']) {
      const targetTool = path.join(repoRoot, 'scripts', tool);
      const helperPath = fs.existsSync(targetTool) ? targetTool : path.join(SCRIPT_DIR, tool);
      hash.update(`scripts/${tool}\0`).update(fs.readFileSync(helperPath));
    }
  for (const dep of upstream(entry, byName))
    hash.update(`${dep}\0${inputHash(repoRoot, dep, byName, memo, visiting)}\0`);
  visiting.delete(name);
  const digest = hash.digest('hex');
  memo.set(name, digest);
  return digest;
}

/** Whether `dir`'s dist/ was built from inputs with this hash. */
export function distMatches(dir, hash) {
  const file = path.join(dir, 'dist', BUILD_HASH_FILE);
  return fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim() === hash;
}

/**
 * The packages among `names` whose dist/ exists but is not current: it was not built from their
 * current inputs (no recorded hash, or another one), or a buildable package they build against
 * has no current dist/. An incremental build of them rebuilds what is missing or stale.
 */
export function staleDists(repoRoot, names) {
  const byName = workspacePackages(repoRoot);
  const memo = new Map();
  const current = new Map();
  const isCurrent = (name) => {
    if (current.has(name)) return current.get(name);
    const entry = byName.get(name);
    const own = distMatches(entry.dir, inputHash(repoRoot, name, byName, memo));
    const deps = upstream(entry, byName).filter((dep) => buildable(byName.get(dep)));
    current.set(name, own && deps.every(isCurrent));
    return current.get(name);
  };
  return names.filter((name) => {
    const entry = byName.get(name);
    if (!entry || !fs.existsSync(path.join(entry.dir, 'dist'))) return false;
    return !isCurrent(name);
  });
}

/** Whether a workspace package has a build of its own (packages without one ship source). */
const buildable = (entry) => Boolean(entry.pkg.scripts?.build);

/**
 * The named packages and every buildable workspace package they build against (chained in the
 * build script or depended on), each after the packages it depends on. A dependency's dist/ is
 * what a dependent compiles against, so it is built (or found current) first.
 */
export function buildOrder(names, byName) {
  const ordered = [];
  const visiting = new Set();
  const visit = (name) => {
    if (ordered.includes(name)) return;
    if (visiting.has(name)) throw new Error(`build-dist-atomic: dependency cycle at ${name}`);
    const entry = byName.get(name);
    if (!entry) throw new Error(`build-dist-atomic: unknown workspace package ${name}`);
    visiting.add(name);
    const chain = parseBuild(entry.pkg.scripts?.build)?.chain ?? [];
    const deps = upstream(entry, byName).filter((dep) => buildable(byName.get(dep)));
    for (const dep of [...chain, ...deps]) visit(dep);
    visiting.delete(name);
    ordered.push(name);
  };
  for (const name of names) visit(name);
  return ordered;
}

/**
 * `ordered` (a buildOrder result) in dependency levels: each package after every workspace
 * package of the build it builds against, and the packages of one level independent of each other.
 */
export function buildLevels(ordered, byName) {
  const inBuild = new Set(ordered);
  const level = new Map();
  const visiting = new Set();
  // buildOrder puts chained builds and requested dependencies first; any other dependency in the
  // build can come later in that order, so a level is settled from the dependencies themselves.
  const depth = (name) => {
    if (level.has(name)) return level.get(name);
    if (visiting.has(name)) throw new Error(`build-dist-atomic: dependency cycle at ${name}`);
    visiting.add(name);
    const below = upstream(byName.get(name), byName).filter((dep) => inBuild.has(dep));
    const value = below.length === 0 ? 0 : 1 + Math.max(...below.map(depth));
    visiting.delete(name);
    level.set(name, value);
    return value;
  };
  const levels = [];
  for (const name of ordered) (levels[depth(name)] ??= []).push(name);
  return levels.filter(Boolean);
}

function tscBinary(repoRoot) {
  const local = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
  return fs.existsSync(local) ? local : 'tsc';
}

// Node has no binding for an atomic exchange of two paths, so it goes through libc.
const EXCHANGE = `import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
a, b = (os.fsencode(p) for p in sys.argv[1:3])
if sys.platform == 'darwin':
    rc = libc.renamex_np(a, b, ctypes.c_uint(2))  # RENAME_SWAP
else:
    rc = libc.renameat2(-100, a, -100, b, ctypes.c_uint(2))  # AT_FDCWD, RENAME_EXCHANGE
sys.exit(0 if rc == 0 else os.strerror(ctypes.get_errno()))
`;

/** Exchange two existing paths in one step; returns null, or why it could not. */
export function exchangePaths(a, b) {
  const result = spawnSync('python3', ['-I', '-c', EXCHANGE, a, b], { encoding: 'utf8' });
  if (result.status === 0) return null;
  return (result.error?.message ?? result.stderr.trim()) || `exit ${result.status}`;
}

/** Put `buildName` in place as dist/; returns how. */
export function switchDist(packageDir, buildName, exchange = exchangePaths) {
  const dist = path.join(packageDir, 'dist');
  const build = path.join(packageDir, buildName);
  if (!fs.lstatSync(dist, { throwIfNoEntry: false })) {
    fs.renameSync(build, dist);
    return 'renamed into place';
  }
  const why = exchange(build, dist);
  if (!why) {
    fs.rmSync(build, { recursive: true, force: true });
    return 'exchanged';
  }
  const old = path.join(packageDir, buildName.replace('.dist-build-', '.dist-old-'));
  fs.renameSync(dist, old);
  try {
    fs.renameSync(build, dist);
  } catch (error) {
    fs.renameSync(old, dist);
    throw error;
  }
  fs.rmSync(old, { recursive: true, force: true });
  return `moved into place (no exchange: ${why})`;
}

// Another run may be compiling the same package right now, so only builds a crash left behind
// an hour ago are removed.
const STALE_MS = 60 * 60 * 1000;
export function pruneStale(packageDir) {
  for (const entry of fs.readdirSync(packageDir)) {
    if (!entry.startsWith('.dist-') || entry === PUBLISH_LOCK) continue;
    const file = path.join(packageDir, entry);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && Date.now() - stat.mtimeMs >= STALE_MS)
      fs.rmSync(file, { recursive: true, force: true });
  }
}

function run(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options });
    child.once('error', reject);
    child.once('close', (code) => resolve(code ?? 1));
  });
}

/**
 * Whether the inputs still hash to `hash` after a compile. The hash was taken before the compiler
 * read them; an edit meanwhile (or a newer build of other inputs) means the output may not match
 * the hash, so it is never recorded under it.
 */
const inputsUnchanged = (repoRoot, name, hash) =>
  inputHash(repoRoot, name, workspacePackages(repoRoot)) === hash;
const inputsCheck = (repoRoot, name, hash) => () => inputsUnchanged(repoRoot, name, hash);

export const PUBLISH_LOCK = '.dist-publish.lock';
export const PUBLISH_LOCK_OWNER = 'owner.json';
const LOCK_WAIT_MS = 120_000;
const LOCK_OWNER_GRACE_MS = 5_000;
let lockSeq = 0;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && 'code' in error && error.code === 'ESRCH');
  }
}

function readLockOwner(lockPath) {
  try {
    const stat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (!stat) return null;
    const ownerFile = stat.isDirectory() ? path.join(lockPath, PUBLISH_LOCK_OWNER) : lockPath;
    const raw = fs.readFileSync(ownerFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0
    )
      return parsed;
  } catch {
    // Missing or unreadable owner record (e.g. external directory lock).
  }
  return null;
}

function tryReclaimStaleLock(dir, lock) {
  const owner = readLockOwner(lock);
  if (owner) {
    if (isPidAlive(owner.pid)) return false;
  } else {
    const stat = fs.lstatSync(lock, { throwIfNoEntry: false });
    if (!stat || Date.now() - stat.mtimeMs < LOCK_OWNER_GRACE_MS) return false;
  }
  const reclaimed = path.join(dir, `.dist-lock-reclaim-${process.pid}-${Date.now()}-${lockSeq++}`);
  try {
    fs.renameSync(lock, reclaimed);
  } catch {
    return false;
  }
  const movedOwner = readLockOwner(reclaimed);
  const stillSameDeadLock = owner
    ? movedOwner !== null &&
      movedOwner.token === owner.token &&
      movedOwner.pid === owner.pid &&
      !isPidAlive(movedOwner.pid)
    : movedOwner === null &&
      (() => {
        const movedStat = fs.lstatSync(reclaimed, { throwIfNoEntry: false });
        return Boolean(movedStat && Date.now() - movedStat.mtimeMs >= LOCK_OWNER_GRACE_MS);
      })();
  if (!stillSameDeadLock) {
    try {
      if (fs.lstatSync(reclaimed).isDirectory()) {
        fs.renameSync(reclaimed, lock);
      } else {
        fs.linkSync(reclaimed, lock);
        fs.rmSync(reclaimed, { force: true });
      }
    } catch {
      // Lock path already re-acquired; leave reclaimed untouched.
    }
    return false;
  }
  fs.rmSync(reclaimed, { recursive: true, force: true });
  return true;
}

/**
 * Run `publish` holding the package's publication lock, acquired atomically via hard-linking a
 * pre-populated owner file ({ pid, token }) onto `.dist-publish.lock` so there is no empty-lock
 * window. Locks owned by dead PIDs are reclaimed immediately; live holders are never evicted by
 * age, and release verifies token ownership before removing the lock.
 */
export async function withPublishLock(dir, name, publish) {
  const lock = path.join(dir, PUBLISH_LOCK);
  const token = `${process.pid}-${Date.now()}-${lockSeq++}`;
  const staged = path.join(dir, `.dist-lock-stage-${token}`);
  const until = Date.now() + LOCK_WAIT_MS;
  fs.writeFileSync(staged, JSON.stringify({ pid: process.pid, token }) + '\n');
  try {
    for (;;) {
      try {
        fs.linkSync(staged, lock);
        break;
      } catch (error) {
        // Held by another builder: reclaim immediately if its owner PID is dead, otherwise wait.
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
        if (tryReclaimStaleLock(dir, lock)) continue;
        if (Date.now() > until)
          throw new Error(
            `build-dist-atomic: ${name}: ${lock} is still held after ${LOCK_WAIT_MS} ms`,
          );
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  } finally {
    fs.rmSync(staged, { force: true });
  }
  try {
    return await publish();
  } finally {
    if (readLockOwner(lock)?.token === token) fs.rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * Switch a finished build (`buildName`, compiled from inputs hashing to `hash`) in as dist/. Under
 * the publication lock the inputs are hashed again: a build whose inputs changed since it started,
 * or one older than a build another process published meanwhile, is removed instead.
 */
export function publishBuild(repoRoot, name, dir, buildName, hash, log = console.log) {
  return withPublishLock(dir, name, () => {
    if (!inputsUnchanged(repoRoot, name, hash)) {
      fs.rmSync(path.join(dir, buildName), { recursive: true, force: true });
      throw new Error(
        `build-dist-atomic: ${name} inputs changed while it built; its dist/ is unchanged, build again`,
      );
    }
    // Inside the new build, so dist/, its hash and its build meta change together in the exchange.
    fs.mkdirSync(path.join(dir, buildName), { recursive: true });
    stampDist(repoRoot, path.join(dir, buildName), hash, inputsCheck(repoRoot, name, hash));
    log(`[build-dist-atomic] ${name}: dist/ ${switchDist(dir, buildName)}`);
  });
}

async function buildOne(repoRoot, name, { dir, pkg }, hash, log) {
  const plan = parseBuild(pkg.scripts?.build);
  if (!plan) {
    log(`[build-dist-atomic] ${name}: build script is not a plain tsc build, using it as is`);
    if ((await run('yarn', ['workspace', name, 'build'], { cwd: repoRoot })) !== 0)
      throw new Error(`build-dist-atomic: ${name} build failed`);
    // This build writes dist/ in place, so only its hash can be withheld.
    await withPublishLock(dir, name, () => {
      if (!inputsUnchanged(repoRoot, name, hash))
        throw new Error(
          `build-dist-atomic: ${name} inputs changed while it built; its dist/ records no hash, build again`,
        );
      stampDist(repoRoot, path.join(dir, 'dist'), hash, inputsCheck(repoRoot, name, hash));
    });
    return;
  }
  pruneStale(dir);
  const buildName = `.dist-build-${Date.now()}-${process.pid}-${builds++}`;
  log(`[build-dist-atomic] building ${name} into ${buildName}...`);
  const args = ['--project', plan.tsconfig, '--outDir', buildName];
  const status = await run(tscBinary(repoRoot), args, { cwd: dir });
  if (status !== 0) {
    fs.rmSync(path.join(dir, buildName), { recursive: true, force: true });
    throw new Error(`build-dist-atomic: ${name} build failed; its dist/ is unchanged`);
  }
  if (plan.assets) copyDistAssets(dir, buildName);
  await publishBuild(repoRoot, name, dir, buildName, hash, log);
}

/**
 * Build the named packages (and the builds they chain) level by level, the packages of a level at
 * the same time. Returns the packages built and those skipped because dist/ was current. A failed
 * build fails the call once its level has settled; later levels do not start.
 */
export async function buildDistAtomic(repoRoot, names, log = console.log, { force = false } = {}) {
  const byName = workspacePackages(repoRoot);
  const memo = new Map();
  const built = [];
  const skipped = [];
  for (const level of buildLevels(buildOrder(names, byName), byName)) {
    const results = await Promise.allSettled(
      level.map(async (name) => {
        const entry = byName.get(name);
        const hash = inputHash(repoRoot, name, byName, memo);
        if (!force && distMatches(entry.dir, hash)) {
          log(`[build-dist-atomic] ${name}: dist/ is current, not rebuilt`);
          skipped.push(name);
          return withPublishLock(entry.dir, name, () =>
            restampDist(repoRoot, entry.dir, hash, inputsCheck(repoRoot, name, hash)),
          );
        }
        await buildOne(repoRoot, name, entry, hash, log);
        built.push(name);
      }),
    );
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
  return { built, skipped };
}

// Run as a script only. Imported (by the CLI, by tests), argv[1] can be anything, even a flag.
const script = process.argv[1];
if (script && fs.existsSync(script) && fs.realpathSync(script) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const [repoRoot, ...names] = args.filter((arg) => arg !== '--force');
  if (!repoRoot || names.length === 0) {
    console.error('usage: build-dist-atomic.mjs [--force] <repoRoot> <@farmslot/package>...');
    process.exit(2);
  }
  try {
    await buildDistAtomic(path.resolve(repoRoot), names, console.log, { force });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
