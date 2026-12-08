import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import type { NativeProfileInfo } from '@farmslot/protocol';

import { nativeProfileEnvironment } from '../account-profiles.js';
import { resolveRunnerLaunchCommand, versionProbeOptions } from '../node-entrypoint.js';
import {
  nativeWorkerEnvironment,
  type NativeWorkerLaunch,
  nativeWorkerLaunchDigest,
} from '../worker-launch.js';

const exec = promisify(execFile);

async function resolveAsdfShim(
  binary: string,
  requested: string,
  cwd: string,
  environment: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  try {
    const resolved = await exec('asdf', ['which', basename(binary)], {
      cwd,
      timeout: 10_000,
      env: environment,
    });
    return resolved.stdout.trim();
  } catch (error) {
    // Fresh worktrees may not select the shim's runtime. For a PATH lookup,
    // continue to another installed executable; explicit paths remain exact.
    if (
      (error as { code?: unknown }).code === 1 &&
      !isAbsolute(requested) &&
      !requested.includes('/')
    )
      return undefined;
    throw error;
  }
}

export async function resolveNativeExecutable(
  binary: string,
  cwd: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<{ executable: string; version: string }> {
  let executable: string | undefined;
  const requested = binary.startsWith('~/')
    ? join(environment.HOME ?? homedir(), binary.slice(2))
    : binary;
  const candidates = isAbsolute(requested)
    ? [requested]
    : requested.includes('/')
      ? [resolve(cwd, requested)]
      : (environment.PATH ?? '')
          .split(delimiter)
          .map((directory) => resolve(cwd, directory, requested));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
    } catch (error) {
      if (['ENOENT', 'EACCES', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
        continue;
      throw error;
    }
    if (candidate.includes('/.asdf/shims/')) {
      executable = await resolveAsdfShim(binary, requested, cwd, environment);
      if (executable === undefined) continue;
    } else executable = candidate;
    break;
  }
  if (!executable) throw new Error(`Install and log into the native ${binary} runner first`);
  executable = await realpath(executable);
  const probe = versionProbeOptions(nativeEnvironment(executable, environment), cwd);
  const launch = resolveRunnerLaunchCommand(executable, ['--version']);
  const result = await exec(launch.command, launch.args, {
    cwd: probe.cwd,
    timeout: 10_000,
    env: probe.env,
  });
  const version = result.stdout.trim();
  if (!version) throw new Error('Native executable did not provide version metadata');
  return { executable, version };
}

export function executionContext(
  workerLaunch?: NativeWorkerLaunch,
  runner?: string,
  profile?: NativeProfileInfo,
): Record<string, string> {
  const environment = profile
    ? nativeProfileEnvironment(
        profile,
        workerLaunch ? nativeWorkerEnvironment(workerLaunch) : process.env,
      )
    : process.env;
  return {
    home: profile ? (environment.HOME ?? homedir()) : homedir(),
    codexHome: environment.CODEX_HOME ?? '',
    claudeConfigDir: environment.CLAUDE_CONFIG_DIR ?? '',
    ...(runner === 'cursor'
      ? {
          cursorConfigDir: environment.CURSOR_CONFIG_DIR ?? '',
          cursorDataDir: environment.CURSOR_DATA_DIR ?? '',
          xdgConfigHome: environment.XDG_CONFIG_HOME ?? '',
        }
      : {}),
    ...(runner === 'grok' ? { grokHome: environment.GROK_HOME ?? '' } : {}),
    ...(workerLaunch ? { workerLaunchDigest: nativeWorkerLaunchDigest(workerLaunch) } : {}),
    ...(profile
      ? {
          profileId: profile.id,
          profileDirectory: profile.directory,
          profileAccountContextId: profile.accountContextId,
        }
      : {}),
  };
}

export function nativeEnvironment(
  executable: string,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  // Native configuration may reference environment credentials. Inherit it in-process only;
  // never persist or send it over IPC. Remove parent Claude invocation context.
  const env: NodeJS.ProcessEnv = {
    ...base,
    PATH: `${dirname(executable)}${delimiter}${base.PATH ?? ''}`,
  };
  delete env.CLAUDECODE;
  return env;
}

export function resolveBaseEnvironment(
  workerLaunch?: NativeWorkerLaunch,
  sessionEnvironmentOverrides?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  if (workerLaunch) return nativeWorkerEnvironment(workerLaunch);
  if (sessionEnvironmentOverrides) {
    const baseEnvironment: NodeJS.ProcessEnv = { ...process.env, ...sessionEnvironmentOverrides };
    if (sessionEnvironmentOverrides.FARMSLOT_URL) delete baseEnvironment.GW_URL;
    return baseEnvironment;
  }
  return process.env;
}
