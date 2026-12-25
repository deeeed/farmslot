import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import {
  isNativeProfileScope,
  type NativeProfileAddParams,
  type NativeProfileInfo,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import { materializeCodexShadowHome } from './account-codex.js';
import { exclusiveProfileOperation, sharedProfileOperation } from './profile-queue.js';
import { nativeRunnerDefinitions } from './registry.js';
import { durableWrite } from './storage.js';

interface AccountConfig {
  version: 1;
  accounts: Record<string, unknown>;
  nativeProfiles?: Record<string, NativeProfileInfo>;
  [key: string]: unknown;
}

function profileId(id: string): void {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) || id === 'ambient')
    throw new Error('Profile label must use lowercase letters, digits, dashes or underscores');
}
function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
function canonicalDirectory(directory: string): string {
  const suffix: string[] = [];
  let existing = directory;
  while (!existsSync(existing)) {
    suffix.unshift(basename(existing));
    existing = dirname(existing);
  }
  return join(realpathSync(existing), ...suffix);
}
export function providerAccountsConfigPath(home = currentFarmPaths('node').config): string {
  return join(home, 'provider-accounts.json');
}
function readConfig(home: string): AccountConfig {
  const file = providerAccountsConfigPath(home);
  if (!existsSync(file)) return { version: 1, accounts: {} };
  return decodeConfig(JSON.parse(readFileSync(file, 'utf8')));
}
function isValidFailoverPriority(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value);
}

function isValidAuthOverlay(runner: string, value: unknown): value is true {
  return runner === 'codex' && value === true;
}

/** Farmslot-created account directories are private: 0700, with 0600 files directly inside. */
function restrictOwnedDirectory(directory: string): void {
  chmodSync(directory, 0o700);
  for (const entry of readdirSync(directory, { withFileTypes: true }))
    // Links lead to the runner's shared home, whose modes are not ours.
    if (entry.isFile()) chmodSync(join(directory, entry.name), 0o600);
}

function decodeConfig(value: unknown): AccountConfig {
  if (
    !object(value) ||
    value.version !== 1 ||
    !object(value.accounts) ||
    (value.nativeProfiles !== undefined && !object(value.nativeProfiles))
  )
    throw new Error('Invalid provider account configuration');
  for (const [id, entry] of Object.entries(value.nativeProfiles ?? {})) {
    profileId(id);
    if (
      !object(entry) ||
      entry.id !== id ||
      typeof entry.runner !== 'string' ||
      typeof entry.directory !== 'string' ||
      !isAbsolute(entry.directory) ||
      typeof entry.accountContextId !== 'string' ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(entry.accountContextId) ||
      Object.keys(entry).some(
        (key) =>
          ![
            'id',
            'runner',
            'directory',
            'accountContextId',
            'state',
            'scope',
            'failoverPriority',
            'authOverlay',
          ].includes(key),
      ) ||
      !['active', 'retiring'].includes(String(entry.state)) ||
      (entry.scope !== undefined && !isNativeProfileScope(entry.scope)) ||
      (entry.failoverPriority !== undefined && !isValidFailoverPriority(entry.failoverPriority)) ||
      (entry.authOverlay !== undefined && !isValidAuthOverlay(entry.runner, entry.authOverlay))
    )
      throw new Error('Invalid native profile configuration');
  }
  return value as AccountConfig;
}
function writeConfig(home: string, config: AccountConfig): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  durableWrite(providerAccountsConfigPath(home), config);
}

export function listNativeProfiles(home = currentFarmPaths('node').config): NativeProfileInfo[] {
  return Object.values(readConfig(home).nativeProfiles ?? {});
}
export async function listNativeProfilesAsync(
  home = currentFarmPaths('node').config,
): Promise<NativeProfileInfo[]> {
  let contents: string;
  try {
    contents = await readFile(providerAccountsConfigPath(home), 'utf8');
  } catch (error) {
    // An undeclared profile source has the same empty inventory as the synchronous reader.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return Object.values(decodeConfig(JSON.parse(contents)).nativeProfiles ?? {});
}
export function findNativeProfile(
  id: string,
  home = currentFarmPaths('node').config,
): NativeProfileInfo | undefined {
  profileId(id);
  return listNativeProfiles(home).find((profile) => profile.id === id);
}
export function requireNativeProfile(
  id: string,
  runner?: string,
  home = currentFarmPaths('node').config,
): NativeProfileInfo {
  const profile = findNativeProfile(id, home);
  if (!profile || profile.state !== 'active')
    throw new Error('Native account profile is unavailable');
  if (runner !== undefined && profile.runner !== runner)
    throw new Error('Native profile belongs to another runner');
  if (!Object.hasOwn(nativeRunnerDefinitions, profile.runner))
    throw new Error('Native profile runner is unavailable');
  return profile;
}
export function assertNativeProfileCurrent(
  profile: NativeProfileInfo,
  home = currentFarmPaths('node').config,
): void {
  const current = requireNativeProfile(profile.id, profile.runner, home);
  if (
    current.accountContextId !== profile.accountContextId ||
    current.directory !== profile.directory
  )
    throw new Error('Native account profile changed; start a new conversation');
}
export function nativeProfileEnvironment(
  profile: NativeProfileInfo,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const definition = nativeRunnerDefinitions[profile.runner];
  if (!definition?.account) throw new Error('Native profile runner is unavailable');
  const env = { ...base };
  for (const key of definition.account.unset) delete env[key];
  return {
    ...env,
    FARMSLOT_HOME: base.FARMSLOT_HOME ?? currentFarmPaths('node').home,
    ...definition.account.environment(profile.directory, base),
  };
}

export function inspectNativeProfile<T>(
  id: string,
  inspect: (profile: NativeProfileInfo) => Promise<T>,
  home = currentFarmPaths('node').config,
): Promise<T> {
  return sharedProfileOperation(home, () => inspect(requireNativeProfile(id, undefined, home)));
}

/**
 * Probes active profiles together (the inspection queue runs four at a time), so a sample of up
 * to four takes as long as its slowest probe rather than their sum. Every probe settles (and
 * stops its runner) before this does; the first failure in profile order is the one reported.
 */
export async function sampleActiveProfiles<T>(
  profiles: readonly NativeProfileInfo[],
  probe: (profile: NativeProfileInfo) => Promise<T>,
): Promise<T[]> {
  const settled = await Promise.allSettled(
    profiles.filter((profile) => profile.state === 'active').map((profile) => probe(profile)),
  );
  const failed = settled.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
  return settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
}

export function addNativeProfile(
  params: NativeProfileAddParams,
  home = currentFarmPaths('node').config,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<NativeProfileInfo> {
  profileId(params.profileId);
  if (!Object.hasOwn(nativeRunnerDefinitions, params.runner))
    throw new Error('Runner has no native profile support');
  if (params.scope !== undefined && !isNativeProfileScope(params.scope))
    throw new Error('Native profile scope must be personal, work, or org');
  if (params.failoverPriority !== undefined && !isValidFailoverPriority(params.failoverPriority))
    throw new Error('Native profile failoverPriority must be a finite integer');
  if (params.authOverlay !== undefined && !isValidAuthOverlay(params.runner, params.authOverlay))
    throw new Error('Native profile authOverlay applies only to Codex and must be true');
  return exclusiveProfileOperation(home, () => {
    const config = readConfig(home);
    const profiles = config.nativeProfiles ?? {};
    const existing = Object.hasOwn(profiles, params.profileId)
      ? profiles[params.profileId]
      : undefined;
    const requested =
      params.directory ?? join(home, 'runner-profiles', params.runner, params.profileId);
    if (!isAbsolute(requested) && !requested.startsWith('~/'))
      throw new Error('Native profile directory must be absolute or start with ~/');
    const directory = resolve(
      requested.startsWith('~/')
        ? join(environment.HOME ?? homedir(), requested.slice(2))
        : requested,
    );
    const canonical = canonicalDirectory(directory);
    // Sessions without a profile already use the standard directory.
    const standard = nativeRunnerDefinitions[params.runner].account.standardDirectory(environment);
    if (canonical === canonicalDirectory(resolve(standard)))
      throw new Error("This is the node's own login; no profile is needed");
    if (existing) {
      if (
        existing.runner === params.runner &&
        existing.directory === canonical &&
        existing.state === 'active'
      ) {
        if (params.directory === undefined && existsSync(canonical))
          restrictOwnedDirectory(canonical);
        return existing;
      }
      throw new Error('Retire the existing profile before changing its account location');
    }
    if (
      Object.values(profiles).some(
        (profile) => profile.runner === params.runner && profile.directory === canonical,
      )
    )
      throw new Error('This native account directory already has a profile');
    mkdirSync(canonical, { recursive: true, mode: 0o700 });
    if (params.runner === 'codex') {
      materializeCodexShadowHome(canonical, canonicalDirectory(resolve(standard)));
    }
    if (params.directory === undefined) restrictOwnedDirectory(canonical);
    const profile: NativeProfileInfo = {
      id: params.profileId,
      runner: params.runner,
      directory: canonical,
      accountContextId: randomUUID(),
      state: 'active',
      ...(params.scope !== undefined ? { scope: params.scope } : {}),
      ...(params.failoverPriority !== undefined
        ? { failoverPriority: params.failoverPriority }
        : {}),
      ...(params.authOverlay ? { authOverlay: true } : {}),
    };
    writeConfig(home, { ...config, nativeProfiles: { ...profiles, [profile.id]: profile } });
    return profile;
  });
}

export function removeNativeProfile(
  id: string,
  accountContextId: string,
  stopSessions: (profile: NativeProfileInfo) => Promise<void>,
  home = currentFarmPaths('node').config,
): Promise<void> {
  profileId(id);
  return exclusiveProfileOperation(home, async () => {
    const config = readConfig(home);
    const profile = Object.hasOwn(config.nativeProfiles ?? {}, id)
      ? config.nativeProfiles![id]
      : undefined;
    if (!profile) return;
    if (profile.accountContextId !== accountContextId)
      throw new Error('Native profile changed; refresh before removing it');
    profile.state = 'retiring';
    writeConfig(home, config);
    await stopSessions(profile);
    const latest = readConfig(home);
    if (latest.nativeProfiles?.[id]?.accountContextId !== accountContextId)
      throw new Error('Native profile changed during retirement');
    delete latest.nativeProfiles[id];
    writeConfig(home, latest);
  });
}
