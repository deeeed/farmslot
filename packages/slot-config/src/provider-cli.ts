import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import type { ProviderCliHealth } from '@farmslot/protocol';

const execute = promisify(execFile);
const MARKER = 'FARMSLOT_PROVIDER_PATH';
export function providerShellPath(platform: NodeJS.Platform = process.platform): string {
  return platform === 'darwin'
    ? '/usr/bin:/bin:/usr/sbin:/sbin'
    : '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
}

export type ProviderCliRunner = (
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
) => Promise<string>;

const run: ProviderCliRunner = async (executable, args, env, timeoutMs = 5_000) => {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return (
      await execute(executable, args, {
        env,
        cwd: os.homedir(),
        signal,
        maxBuffer: 1024 * 1024,
      })
    ).stdout;
  } catch (error) {
    // Keep deadline expiry distinct from a command failure or a version result.
    if (signal.aborted) throw signal.reason;
    throw error;
  }
};

function probeEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // Probe the invoked executable, without a caller's provider override delegating elsewhere.
  for (const name of Object.keys(env)) {
    if (name.endsWith('_BIN') || name.endsWith('_PACKAGE_ROOT')) delete env[name];
  }
  return env;
}

export async function poolProviderRoots(poolFile: string): Promise<string[]> {
  const pool = JSON.parse(await readFile(poolFile, 'utf8'));
  return [
    ...new Set<string>(
      Object.entries(pool.env ?? {})
        .filter(([name, value]) => name.endsWith('_PACKAGE_ROOT') && typeof value === 'string')
        .map(([, value]) => String(value)),
    ),
  ];
}

async function providerMetadata(root: string) {
  const metadata = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  if (
    typeof metadata.name !== 'string' ||
    !/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(metadata.name) ||
    typeof metadata.version !== 'string' ||
    !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(metadata.version)
  ) {
    throw new Error('Pinned provider must declare an exact package name and version');
  }
  const bins: Record<string, string> =
    typeof metadata.bin === 'string'
      ? { [metadata.name.split('/').at(-1)]: metadata.bin }
      : metadata.bin;
  if (
    !bins ||
    Object.keys(bins).length === 0 ||
    Object.entries(bins).some(
      ([name, file]) =>
        !/^[a-zA-Z0-9._-]+$/.test(name) ||
        typeof file !== 'string' ||
        path.relative(root, path.resolve(root, file)).startsWith('..'),
    )
  ) {
    throw new Error('Pinned provider must declare checkout-contained public binaries');
  }
  return { name: metadata.name as string, version: metadata.version as string, bins };
}

/**
 * Compare two dotted semver-like versions (`major.minor.patch[-pre]`).
 * Returns >0 if `actual` is newer than `expected`, 0 if equal, <0 if older,
 * or `null` when either value cannot be parsed as a comparable version.
 */
export function compareProviderVersion(actual: string, expected: string): number | null {
  if (actual === expected) return 0;
  const parse = (value: string) => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value.trim());
    if (!match) return null;
    return {
      major: Number(match[1]),
      minor: Number(match[2]),
      patch: Number(match[3]),
      pre: match[4],
    };
  };
  const left = parse(actual);
  const right = parse(expected);
  if (!left || !right) return null;
  const core = left.major - right.major || left.minor - right.minor || left.patch - right.patch;
  if (core !== 0) return Math.sign(core);
  if (left.pre === right.pre) return 0;
  if (left.pre === undefined) return 1;
  if (right.pre === undefined) return -1;
  return left.pre < right.pre ? -1 : 1;
}

function applyProviderBinaryVersionVerdict(health: ProviderCliHealth): void {
  // A later timeout must never hide stale/older drift already measured on another PATH.
  // Newer versions than pinned are allowed with a warning recording both versions.
  const olderOrInvalid: typeof health.binaries = [];
  const newerBinaries: typeof health.binaries = [];
  for (const binary of health.binaries) {
    const cmp = compareProviderVersion(binary.version, health.expectedVersion);
    if (cmp === null || cmp < 0) olderOrInvalid.push(binary);
    else if (cmp > 0) newerBinaries.push(binary);
  }
  if (olderOrInvalid.length) {
    health.ok = false;
    health.status = 'version-mismatch';
    health.reason = olderOrInvalid
      .map(
        (binary) =>
          `${binary.scope} ${binary.name}: ${binary.version}, expected ${health.expectedVersion}`,
      )
      .join('; ');
  } else if (health.ok && newerBinaries.length) {
    const detail = newerBinaries
      .map(
        (binary) =>
          `${binary.scope} ${binary.name}: ${binary.version} (newer than pinned ${health.expectedVersion})`,
      )
      .join('; ');
    health.reason = health.reason
      ? `${health.reason}; ${detail}`
      : `Newer provider CLI allowed: ${detail}`;
    console.warn(`[provider-cli] ${health.packageName}: ${health.reason}`);
  }
}

async function collectProviderShellPaths(
  env: NodeJS.ProcessEnv,
  runner: ProviderCliRunner,
): Promise<Array<{ scope: string; path: string }>> {
  const shell = process.env.SHELL || (os.platform() === 'darwin' ? '/bin/zsh' : '/bin/bash');
  const shellPaths: Array<{ scope: string; path: string }> = [
    { scope: 'node', path: env.PATH ?? '' },
  ];
  for (const mode of ['non-interactive', 'login', 'interactive']) {
    const flag = mode === 'non-interactive' ? '-c' : mode === 'login' ? '-lc' : '-lic';
    const output = await runner(
      shell,
      [flag, `printf '\\0${MARKER}\\0%s\\0' "$PATH"`],
      { ...env, PATH: providerShellPath() },
      30_000,
    );
    const fields = output.split('\0');
    const marker = fields.lastIndexOf(MARKER);
    if (marker < 0 || !fields[marker + 1]) throw new Error(`${mode} shell did not report its PATH`);
    shellPaths.push({ scope: mode, path: fields[marker + 1] });
  }
  return shellPaths;
}

export async function inspectProviderCli(
  root: string,
  runner: ProviderCliRunner = run,
): Promise<ProviderCliHealth> {
  const health: ProviderCliHealth = {
    root,
    packageName: 'unknown',
    expectedVersion: 'unknown',
    ok: false,
    status: 'probe-error',
    checkedAt: new Date().toISOString(),
    binaries: [],
  };
  try {
    const metadata = await providerMetadata(root);
    health.packageName = metadata.name;
    health.expectedVersion = metadata.version;
    const env = probeEnvironment();
    const shellPaths = await collectProviderShellPaths(env, runner);
    const versions = new Map<string, Promise<string>>();
    const version = async (file: string, searchPath = env.PATH) => {
      const resolved = await realpath(file);
      const key = `${resolved}\0${searchPath}`;
      let result = versions.get(key);
      if (!result) {
        result = runner(file, ['--version'], { ...env, PATH: searchPath }).then((stdout) =>
          stdout.trim(),
        );
        versions.set(key, result);
      }
      return result;
    };
    const rootWarnings: string[] = [];
    for (const [name, relative] of Object.entries(metadata.bins)) {
      const rootVersion = await version(path.join(root, relative));
      const rootCmp = compareProviderVersion(rootVersion, metadata.version);
      if (rootCmp === null || rootCmp < 0) {
        health.status = 'version-mismatch';
        throw new Error(`${name}: pinned binary does not match its package version`);
      }
      if (rootCmp > 0) {
        rootWarnings.push(
          `pinned ${name}: ${rootVersion} (newer than package version ${metadata.version})`,
        );
      }
      for (const item of shellPaths) {
        let found = false;
        const candidates = [
          ...new Set(item.path.split(path.delimiter).map((dir) => path.resolve(dir || '.', name))),
        ];
        for (const candidate of candidates) {
          try {
            await access(candidate, constants.X_OK);
          } catch (error) {
            if (
              error instanceof Error &&
              'code' in error &&
              ['ENOENT', 'EACCES', 'ENOTDIR'].includes(String(error.code))
            )
              continue;
            throw error;
          }
          found = true;
          const actual = await version(candidate, item.path);
          health.binaries.push({ name, path: candidate, scope: item.scope, version: actual });
        }
        if (!found) throw new Error(`${name}: missing from ${item.scope} PATH`);
      }
    }
    health.ok = true;
    health.status = 'verified';
    if (rootWarnings.length > 0) {
      health.reason = `Newer provider CLI allowed: ${rootWarnings.join('; ')}`;
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      health.status = 'probe-timeout';
      health.loadAvg1 = os.loadavg()[0];
      health.reason =
        health.loadAvg1 > os.availableParallelism()
          ? 'Probe timed out under load'
          : 'Probe timed out';
    } else {
      health.reason = error instanceof Error ? error.message : String(error);
    }
  }
  applyProviderBinaryVersionVerdict(health);
  return health;
}

export async function installProviderCli(
  root: string,
  prefix?: string,
  runner: ProviderCliRunner = run,
): Promise<ProviderCliHealth> {
  const metadata = await providerMetadata(root);
  await runner(
    'npm',
    [
      'install',
      '--global',
      ...(prefix ? ['--prefix', prefix] : []),
      `${metadata.name}@${metadata.version}`,
    ],
    process.env,
    120_000,
  );
  const health = await inspectProviderCli(root, runner);
  if (!health.ok) throw new Error(`Provider rollout failed: ${health.reason}`);
  return health;
}
