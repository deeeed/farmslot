import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const NODE22_BIN_ENV = 'FARMSLOT_NODE22_BIN';

const NODE_EXE = process.platform === 'win32' ? 'node.exe' : 'node';
const versionCache = new Map();

function isExecutableFile(filePath) {
  if (!existsSync(filePath)) return false;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    // Non-executable or inaccessible candidate; caller treats it as unavailable.
    return false;
  }
}

function parseSemver(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  return match ? match.slice(1).map(Number) : null;
}

function compareSemverDesc(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return b[i] - a[i];
  }
  return 0;
}

function sameExecutable(a, b) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    // Fall back to string equality if a path cannot be canonicalized.
    return path.resolve(a) === path.resolve(b);
  }
}

/** Query the Node version reported by `nodeBin` (cached by path). */
export function readNodeVersion(nodeBin) {
  if (sameExecutable(nodeBin, process.execPath)) return process.versions.node;
  if (versionCache.has(nodeBin)) return versionCache.get(nodeBin);
  // Strip NODE_OPTIONS so caller preloads (e.g. test process counters) never run in the probe.
  const { NODE_OPTIONS: _ignored, ...probeEnv } = process.env;
  const result = spawnSync(nodeBin, ['-p', 'process.versions.node'], {
    encoding: 'utf8',
    env: probeEnv,
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const version = result.status === 0 ? (result.stdout ?? '').trim() : null;
  const parsed = version && parseSemver(version) ? version : null;
  versionCache.set(nodeBin, parsed);
  return parsed;
}

function assertNode22Binary(nodeBin, raw, probeVersion) {
  const version = probeVersion(nodeBin);
  const semver = version ? parseSemver(version) : null;
  if (!semver || semver[0] !== 22) {
    throw new Error(
      `${NODE22_BIN_ENV} must point to Node 22, got ${version ? `v${version}` : 'non-Node executable'} (${raw})`,
    );
  }
  return version;
}

/**
 * Resolve an explicitly configured `FARMSLOT_NODE22_BIN`, which may point to either
 * a Node bin directory (`/path/to/22.x/bin`) or the executable itself (`/path/to/22.x/bin/node`).
 * Validates that the target actually runs Node 22. Returns `null` when unset; throws when
 * explicitly set to a missing, non-executable, or non-Node-22 path.
 */
export function resolveConfiguredNode22(
  env = process.env,
  { probeVersion = readNodeVersion } = {},
) {
  const raw = env[NODE22_BIN_ENV]?.trim();
  if (!raw) return null;
  const resolved = path.resolve(raw);
  let nodeBin = null;
  let binDir = null;
  if (isExecutableFile(resolved)) {
    if (path.basename(resolved) !== NODE_EXE) {
      throw new Error(
        `${NODE22_BIN_ENV} must point to a ${NODE_EXE} executable or bin directory containing ${NODE_EXE}: ${raw}`,
      );
    }
    nodeBin = resolved;
    binDir = path.dirname(resolved);
  } else {
    const nested = path.join(resolved, NODE_EXE);
    if (isExecutableFile(nested)) {
      nodeBin = nested;
      binDir = resolved;
    }
  }
  if (!nodeBin || !binDir) {
    throw new Error(
      `${NODE22_BIN_ENV} does not point to an executable ${NODE_EXE} binary or bin directory: ${raw}`,
    );
  }
  const version = assertNode22Binary(nodeBin, raw, probeVersion);
  return { nodeBin, binDir, version, source: 'env' };
}

/**
 * Find a local Node 22 runtime: explicit `FARMSLOT_NODE22_BIN`, the current process
 * when already running Node 22, or the newest Node 22 under asdf's installs directory.
 * Returns `null` when Node 22 is absent (never throws unless `FARMSLOT_NODE22_BIN` is invalid).
 */
export function discoverNode22(
  env = process.env,
  {
    home = homedir(),
    currentVersion = process.versions.node,
    currentExecPath = process.execPath,
    probeVersion = readNodeVersion,
  } = {},
) {
  const configured = resolveConfiguredNode22(env, { probeVersion });
  if (configured) return configured;

  const current = parseSemver(currentVersion);
  if (current && current[0] === 22 && isExecutableFile(currentExecPath)) {
    return {
      nodeBin: currentExecPath,
      binDir: path.dirname(currentExecPath),
      version: currentVersion,
      source: 'current',
    };
  }

  const asdfRoot = env.ASDF_DATA_DIR?.trim() || path.join(home, '.asdf');
  const installsDir = path.join(asdfRoot, 'installs', 'nodejs');
  if (!existsSync(installsDir)) return null;

  const candidates = [];
  for (const entry of readdirSync(installsDir)) {
    const semver = parseSemver(entry);
    if (!semver || semver[0] !== 22) continue;
    const binDir = path.join(installsDir, entry, 'bin');
    const nodeBin = path.join(binDir, NODE_EXE);
    if (isExecutableFile(nodeBin)) candidates.push({ semver, nodeBin, binDir });
  }
  candidates.sort((a, b) => compareSemverDesc(a.semver, b.semver));
  for (const candidate of candidates) {
    const version = probeVersion(candidate.nodeBin);
    const semver = version ? parseSemver(version) : null;
    if (semver && semver[0] === 22) {
      return { nodeBin: candidate.nodeBin, binDir: candidate.binDir, version, source: 'asdf' };
    }
  }
  return null;
}

/** Prepend `runtime.binDir` to `PATH` and export `FARMSLOT_NODE22_BIN` so child commands stay on Node 22. */
export function envWithNodeBin(env, runtime) {
  if (!runtime) return { ...env };
  const currentPath = env.PATH ?? '';
  const entries = currentPath ? currentPath.split(path.delimiter) : [];
  const nextPath =
    entries[0] === runtime.binDir
      ? currentPath
      : [runtime.binDir, ...entries.filter((entry) => entry && entry !== runtime.binDir)].join(
          path.delimiter,
        );
  return {
    ...env,
    PATH: nextPath,
    [NODE22_BIN_ENV]: runtime.nodeBin,
  };
}
