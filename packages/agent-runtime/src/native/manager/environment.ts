import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import type { NativeProfileInfo } from '@farmslot/protocol';

import { withoutSecrets } from '../account-common.js';
import { nativeProfileEnvironment } from '../account-profiles.js';
import { blindRunnerHomes } from '../blind-boundary.js';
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

function executableCandidates(
  binary: string,
  cwd: string,
  environment: NodeJS.ProcessEnv,
): { requested: string; candidates: string[] } {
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
  return { requested, candidates };
}

/**
 * Whether npm is replacing this command. A global update (Claude Code runs its own) renames it to
 * `.<name>-<hash>` in place, and removes that only after the new package's install scripts end.
 * Until then the command is absent, or a stub that fails.
 */
async function npmIsReplacing(command: string): Promise<boolean> {
  const retired = `.${basename(command)}-`;
  try {
    return (await readdir(dirname(command))).some(
      (name) => name.startsWith(retired) && /^[A-Za-z0-9]{1,8}$/.test(name.slice(retired.length)),
    );
  } catch (error) {
    // A PATH entry that is absent or unreadable holds no command npm could be replacing.
    if (['ENOENT', 'EACCES', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
      return false;
    throw error;
  }
}

class RunnerBeingReplacedError extends Error {}

async function probeNativeExecutable(
  binary: string,
  cwd: string,
  environment: NodeJS.ProcessEnv,
  waitForReplacement: boolean,
): Promise<{ executable: string; version: string }> {
  let executable: string | undefined;
  const { requested, candidates } = executableCandidates(binary, cwd, environment);
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
        throw error;
      // Not a later PATH entry's copy: that may be another version.
      if (waitForReplacement && (await npmIsReplacing(candidate)))
        throw new RunnerBeingReplacedError(`npm is replacing ${candidate}`);
      continue;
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

const NPM_REPLACEMENT_WAIT_MS = 30_000;
const NPM_REPLACEMENT_POLL_MS = 250;

/** Resolve a runner and its version, waiting out an npm update that is replacing it. */
export async function resolveNativeExecutable(
  binary: string,
  cwd: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<{ executable: string; version: string }> {
  const deadline = Date.now() + NPM_REPLACEMENT_WAIT_MS;
  let replaced = false;
  for (;;) {
    const waiting = Date.now() < deadline;
    try {
      return await probeNativeExecutable(binary, cwd, environment, waiting);
    } catch (error) {
      if (error instanceof RunnerBeingReplacedError) replaced = true;
      else {
        const { candidates } = executableCandidates(binary, cwd, environment);
        const replacing = (await Promise.all(candidates.map(npmIsReplacing))).includes(true);
        // An update seen on the last failure and gone now has just ended: probe its result once.
        if ((!replacing && !replaced) || !waiting) throw error;
        replaced = replacing;
      }
      await sleep(NPM_REPLACEMENT_POLL_MS);
    }
  }
}

/**
 * Bind standalone session environment overrides to a journal context without storing raw values.
 */
export function nativeSessionEnvDigest(env: Readonly<Record<string, string>>): string {
  const entries = Object.entries(env).sort(([a], [b]) => a.localeCompare(b));
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

export function executionContext(
  workerLaunch?: NativeWorkerLaunch,
  runner?: string,
  profile?: NativeProfileInfo,
  sessionEnv?: Readonly<Record<string, string>>,
  continuation?: { continuedFrom?: string; continuedHome?: string },
): Record<string, string> {
  const environment = profile
    ? nativeProfileEnvironment(
        profile,
        workerLaunch ? nativeWorkerEnvironment(workerLaunch) : process.env,
      )
    : process.env;
  return {
    ...(continuation?.continuedFrom
      ? { continuedFrom: continuation.continuedFrom, continuedHome: continuation.continuedHome }
      : {}),
    home: profile ? (environment.HOME ?? homedir()) : homedir(),
    ...(workerLaunch?.blind
      ? blindRunnerHomes(
          workerLaunch.blind,
          workerLaunch.environment.set,
          nativeWorkerEnvironment(workerLaunch),
        )
      : {
          codexHome: environment.CODEX_HOME ?? '',
          claudeConfigDir: environment.CLAUDE_CONFIG_DIR ?? '',
        }),
    ...(runner === 'cursor'
      ? {
          cursorConfigDir: environment.CURSOR_CONFIG_DIR ?? '',
          cursorDataDir: environment.CURSOR_DATA_DIR ?? '',
          xdgConfigHome: environment.XDG_CONFIG_HOME ?? '',
        }
      : {}),
    ...(runner === 'grok' ? { grokHome: environment.GROK_HOME ?? '' } : {}),
    ...(workerLaunch ? { workerLaunchDigest: nativeWorkerLaunchDigest(workerLaunch) } : {}),
    ...(workerLaunch?.blind ? { blindCapsule: workerLaunch.blind.capsule } : {}),
    ...(!workerLaunch && sessionEnv && Object.keys(sessionEnv).length > 0
      ? { sessionEnvDigest: nativeSessionEnvDigest(sessionEnv) }
      : {}),
    ...(profile
      ? {
          profileId: profile.id,
          profileDirectory: profile.directory,
          profileAccountContextId: profile.accountContextId,
        }
      : {}),
  };
}

/**
 * Prepend operator-provided `PATH` entries ahead of the base runner/host `PATH` while removing
 * duplicates and retaining required runner and system directories.
 */
export function mergeNativeSessionPath(overridePath: string, basePath: string | undefined): string {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const raw of [overridePath, basePath ?? '']) {
    for (const entry of raw.split(delimiter)) {
      if (!entry || seen.has(entry)) continue;
      seen.add(entry);
      merged.push(entry);
    }
  }
  return merged.join(delimiter);
}

/**
 * Merge validated standalone session environment overrides into the spawned runner environment.
 * Preserves `PATH` precedence (user entries first, followed by deduplicated runner/host entries)
 * and keeps named account profile isolation authoritative when a profile is active.
 */
export function applyStandaloneSessionEnv(
  base: NodeJS.ProcessEnv,
  overrides: Readonly<Record<string, string>> | undefined,
  profile?: NativeProfileInfo,
): NodeJS.ProcessEnv {
  if (!overrides || Object.keys(overrides).length === 0) return withoutSecrets(base);
  const mergedEntries: Array<[string, string | undefined]> = Object.entries(base);
  let pathOverride: string | undefined;
  for (const [key, value] of Object.entries(overrides)) {
    if (key === 'PATH') {
      pathOverride = value;
      continue;
    }
    mergedEntries.push([key, value]);
  }
  const env: NodeJS.ProcessEnv = Object.fromEntries(mergedEntries);
  if (pathOverride !== undefined) {
    env.PATH = mergeNativeSessionPath(pathOverride, base.PATH);
  }
  const stripped = withoutSecrets(env);
  return profile ? nativeProfileEnvironment(profile, stripped) : stripped;
}

export function nativeEnvironment(
  executable: string,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  // Native configuration may reference provider credentials. Inherit them in-process only; never
  // persist or send them over IPC. Farmslot's own secrets and the parent Claude context are removed.
  return withoutSecrets({
    ...base,
    PATH: `${dirname(executable)}${delimiter}${base.PATH ?? ''}`,
  });
}

function inheritedEnvironment(
  workerLaunch?: NativeWorkerLaunch,
  sessionEnvironmentOverrides?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  if (workerLaunch) return nativeWorkerEnvironment(workerLaunch);
  if (sessionEnvironmentOverrides) {
    const baseEnvironment: NodeJS.ProcessEnv = { ...process.env, ...sessionEnvironmentOverrides };
    if (sessionEnvironmentOverrides.FARMSLOT_URL) delete baseEnvironment.GW_URL;
    return withoutSecrets(baseEnvironment);
  }
  return withoutSecrets(process.env);
}

/** Only a blind trial's boundary may turn skills off; it adds the marker back after this. */
export function resolveBaseEnvironment(
  ...launch: Parameters<typeof inheritedEnvironment>
): NodeJS.ProcessEnv {
  const { FARMSLOT_BLIND_NO_SKILLS: _ignored, ...environment } = inheritedEnvironment(...launch);
  return environment;
}
