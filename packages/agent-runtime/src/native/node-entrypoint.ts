import { accessSync, closeSync, constants, openSync, readSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, parse } from 'node:path';

const ENV_NODE_SHEBANG = /^#!\s*\/usr\/bin\/env\s+node[ \t]*\r?$/;
const SHEBANG_PROBE_BYTES = 256;

/**
 * Returns true when `executable` is executable and starts with a `#!/usr/bin/env node` shebang.
 * Reading a small prefix avoids loading native binaries and falls back cleanly on unreadable or
 * non-executable paths so callers observe the normal spawn error.
 */
export function hasEnvNodeShebang(executable: string): boolean {
  let fd: number | undefined;
  try {
    accessSync(executable, constants.X_OK);
    fd = openSync(executable, 'r');
    const buffer = Buffer.alloc(SHEBANG_PROBE_BYTES);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
    if (bytesRead < 2 || buffer[0] !== 0x23 || buffer[1] !== 0x21) return false;
    const prefix = buffer.subarray(0, bytesRead).toString('utf8');
    const newline = prefix.indexOf('\n');
    const firstLine = newline === -1 ? prefix : prefix.slice(0, newline);
    return ENV_NODE_SHEBANG.test(firstLine);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Launches `#!/usr/bin/env node` runner entrypoints directly with Farmslot's live `process.execPath`
 * so a target repository's `.nvmrc` / `.tool-versions` / `.node-version` cannot break runner
 * startup through a version-manager shim on `PATH`, while keeping `PATH` untouched for project tools.
 */
export function resolveRunnerLaunchCommand(
  executable: string,
  args: readonly string[],
): { command: string; args: string[] } {
  if (hasEnvNodeShebang(executable)) {
    return { command: process.execPath, args: [executable, ...args] };
  }
  return { command: executable, args: [...args] };
}

/** Prepends `entry` to a `PATH` string when it is not already the first segment. */
export function prependPathEntry(pathValue: string | undefined, entry: string): string {
  const entries = (pathValue ?? '').split(delimiter).filter(Boolean);
  if (entries[0] === entry) return entries.join(delimiter);
  return [entry, ...entries.filter((item) => item !== entry)].join(delimiter);
}

/**
 * Builds isolated spawn options for runner `--version` probes:
 * - preserves an explicit filesystem root (`/` on POSIX) since it is already neutral;
 * - otherwise uses `os.tmpdir()` instead of the target repository `cwd` so repository `.nvmrc` /
 *   `.tool-versions` / `.node-version` files cannot intercept version-manager shims;
 * - prepends `dirname(process.execPath)` to `PATH` so `#!/usr/bin/env node` resolves to Farmslot's
 *   live Node runtime ahead of any broken version-manager shim.
 */
export function versionProbeOptions(
  env: NodeJS.ProcessEnv,
  cwd?: string,
): {
  cwd: string;
  env: NodeJS.ProcessEnv;
} {
  const probeCwd = cwd && parse(cwd).root === cwd ? cwd : tmpdir();
  return {
    cwd: probeCwd,
    env: {
      ...env,
      PATH: prependPathEntry(env.PATH, dirname(process.execPath)),
    },
  };
}
