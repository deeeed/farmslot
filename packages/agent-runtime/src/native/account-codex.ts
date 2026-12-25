import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import {
  accountObject,
  accountProtocolProbe,
  accountString,
  observeNativeAccount,
  signedOutAccount,
  unavailableAccount,
} from './account-common.js';
import { codexRateLimitWindows } from './account-quota.js';
import type { NativeAccountProbeOptions, NativeAccountState } from './account-types.js';
import { JsonLineProcess } from './process.js';

const RATE_LIMIT_READ_TIMEOUT_MS = 8_000;
type RateLimitSnapshot = { primary?: unknown; secondary?: unknown } | null;

/** Shared non-auth directories symlinked from the shared Codex home into each shadow profile. */
export const CODEX_SHARED_DIRECTORIES = [
  'sessions',
  'archived_sessions',
  'sqlite',
  'shell_snapshots',
  'worktrees',
  'skills',
  'plugins',
  'cache',
  'logs',
  'mcp-oauth-locks',
  'thread-writer-locks',
] as const;

const PRIVATE_CODEX_ENTRIES = new Set(['auth.json', 'auth.lock', 'models_cache.json']);
const PARTITIONED_MODELS_CACHE_PATTERN = /^models_cache\.[^.]+\.json$/;
const SQLITE_ENTRY_PATTERN = /\.sqlite(?:-wal|-shm|-journal)?$/i;
const SHADOW_LOCAL_ENTRIES = new Set(['log', 'memories', 'tmp', '.DS_Store']);
const REPLACEABLE_RUNTIME_ENTRIES = new Set([
  'mcp-oauth-locks',
  'thread-writer-locks',
  '.sqlite-maintenance.lock',
]);

function isPrivateCodexEntry(entryName: string): boolean {
  return PRIVATE_CODEX_ENTRIES.has(entryName) || PARTITIONED_MODELS_CACHE_PATTERN.test(entryName);
}

function canonicalOrResolvedPath(target: string): string {
  return existsSync(target) ? realpathSync(target) : resolve(target);
}

function resolveSharedCodexHome(
  shadowHomePath: string,
  base: NodeJS.ProcessEnv = process.env,
): string {
  const fromSqlite = base.CODEX_SQLITE_HOME?.trim();
  if (fromSqlite) return resolve(fromSqlite);
  const fromCodex = base.CODEX_HOME?.trim();
  if (fromCodex && canonicalOrResolvedPath(fromCodex) !== canonicalOrResolvedPath(shadowHomePath)) {
    return resolve(fromCodex);
  }
  return resolve(join(base.HOME || homedir(), '.codex'));
}

function ensurePrivateShadowFiles(shadowHomePath: string): void {
  const authPath = join(shadowHomePath, 'auth.json');
  const authStat = lstatSync(authPath, { throwIfNoEntry: false });
  if (authStat?.isSymbolicLink()) {
    throw new Error(
      `Codex shadow home private entry 'auth.json' at '${authPath}' must be a real file, not a symlink`,
    );
  }
  if (authStat?.isFile()) {
    chmodSync(authPath, 0o600);
  }
  for (const entryName of readdirSync(shadowHomePath)) {
    if (entryName === 'auth.json') continue;
    const entryPath = join(shadowHomePath, entryName);
    const stat = lstatSync(entryPath, { throwIfNoEntry: false });
    if (!stat) continue;
    if (isPrivateCodexEntry(entryName) || SQLITE_ENTRY_PATTERN.test(entryName)) {
      if (stat.isSymbolicLink()) {
        rmSync(entryPath, { force: true });
      } else if (isPrivateCodexEntry(entryName) && stat.isFile()) {
        chmodSync(entryPath, 0o600);
      }
    }
  }
}

function ensureShadowSymlink(
  sharedHomePath: string,
  shadowHomePath: string,
  entryName: string,
): void {
  const target = join(sharedHomePath, entryName);
  const link = join(shadowHomePath, entryName);
  const existing = lstatSync(link, { throwIfNoEntry: false });
  if (!existing) {
    symlinkSync(target, link);
    return;
  }
  if (existing.isSymbolicLink()) {
    const resolvedTarget = resolve(dirname(link), readlinkSync(link));
    if (resolvedTarget !== resolve(target)) {
      rmSync(link, { force: true });
      symlinkSync(target, link);
    }
    return;
  }
  if (REPLACEABLE_RUNTIME_ENTRIES.has(entryName)) {
    if (entryName === 'thread-writer-locks' && existing.isDirectory()) {
      const locks = readdirSync(link);
      if (locks.some((name) => name.endsWith('.lock') && name !== '.coordination.lock')) {
        return;
      }
    }
    rmSync(link, { recursive: true, force: true });
    symlinkSync(target, link);
    return;
  }
  if (existing.isDirectory()) {
    // Non-recursive rmdir fails with ENOTEMPTY if a writer populates the directory concurrently.
    if (readdirSync(link).length === 0) {
      rmdirSync(link);
      symlinkSync(target, link);
      return;
    }
    if (entryName === 'sessions' || entryName === 'archived_sessions') {
      throw new Error(
        `Codex shadow home '${shadowHomePath}' has a non-empty local '${entryName}' directory; migrate or remove it before sharing '${target}'`,
      );
    }
  }
}

function assertNoNonEmptyLocalSessionDirs(shadowHomePath: string, sharedHomePath: string): void {
  for (const entryName of ['sessions', 'archived_sessions'] as const) {
    const link = join(shadowHomePath, entryName);
    const existing = lstatSync(link, { throwIfNoEntry: false });
    if (existing?.isDirectory() && !existing.isSymbolicLink() && readdirSync(link).length > 0) {
      throw new Error(
        `Codex shadow home '${shadowHomePath}' has a non-empty local '${entryName}' directory; migrate or remove it before sharing '${join(sharedHomePath, entryName)}'`,
      );
    }
  }
}

/**
 * Materialize an `authOverlay` shadow-home layout for a Codex native profile:
 * - Symlinks shared non-auth directories (`sessions`, `archived_sessions`, `skills`, etc.)
 *   from `sharedHomePath` into `shadowHomePath`.
 * - Keeps `auth.json`, `auth.lock`, and `models_cache*.json` strictly private (`0600`).
 * - Refuses symlinked `auth.json`.
 */
export function materializeCodexShadowHome(
  shadowHomePath: string,
  sharedHomePath: string,
): { sharedHomePath: string; shadowHomePath: string } {
  const canonicalShadow = canonicalOrResolvedPath(shadowHomePath);
  const canonicalShared = canonicalOrResolvedPath(sharedHomePath);
  if (canonicalShadow === canonicalShared) {
    throw new Error(
      `Codex shadow home path '${canonicalShadow}' must differ from shared home path '${canonicalShared}'`,
    );
  }

  mkdirSync(canonicalShared, { recursive: true, mode: 0o700 });
  mkdirSync(canonicalShadow, { recursive: true, mode: 0o700 });
  chmodSync(canonicalShadow, 0o700);
  // Pre-validate local session directories before creating any symlinks so refusal never
  // leaves a partially converted shadow home.
  assertNoNonEmptyLocalSessionDirs(canonicalShadow, canonicalShared);

  for (const dir of CODEX_SHARED_DIRECTORIES) {
    mkdirSync(join(canonicalShared, dir), { recursive: true, mode: 0o700 });
  }

  ensurePrivateShadowFiles(canonicalShadow);

  const sharedEntries = new Set<string>(CODEX_SHARED_DIRECTORIES);
  for (const entryName of readdirSync(canonicalShared)) {
    if (
      !isPrivateCodexEntry(entryName) &&
      !SHADOW_LOCAL_ENTRIES.has(entryName) &&
      !SQLITE_ENTRY_PATTERN.test(entryName)
    ) {
      sharedEntries.add(entryName);
    }
  }

  for (const entryName of sharedEntries) {
    if (isPrivateCodexEntry(entryName)) continue;
    ensureShadowSymlink(canonicalShared, canonicalShadow, entryName);
  }

  ensurePrivateShadowFiles(canonicalShadow);
  return { sharedHomePath: canonicalShared, shadowHomePath: canonicalShadow };
}

/**
 * Build the Codex profile environment using `authOverlay` shadow-home parity:
 * sets `CODEX_HOME` to the profile directory and exports `CODEX_SQLITE_HOME` pointing
 * at the shared Codex home, materializing symlinks and verifying private `auth.json`
 * whenever the profile directory is distinct from the shared home.
 */
export function codexProfileEnvironment(
  directory: string,
  base: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const sharedHomePath = resolveSharedCodexHome(directory, base);
  if (canonicalOrResolvedPath(directory) === canonicalOrResolvedPath(sharedHomePath)) {
    return { CODEX_HOME: directory };
  }
  if (existsSync(directory)) {
    const materialized = materializeCodexShadowHome(directory, sharedHomePath);
    return {
      CODEX_HOME: directory,
      CODEX_SQLITE_HOME: materialized.sharedHomePath,
    };
  }
  return {
    CODEX_HOME: directory,
    CODEX_SQLITE_HOME: sharedHomePath,
  };
}

/** Live quota over the probe's app-server; absent when the account cannot report one. */
async function codexSeatQuota(
  read: () => Promise<unknown>,
  updated: () => unknown,
): Promise<Pick<NativeAccountState, 'quota'>> {
  let timer: NodeJS.Timeout | undefined;
  const response = await Promise.race([
    read(),
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), RATE_LIMIT_READ_TIMEOUT_MS);
    }),
  ]).catch(() => {
    // Quota is advisory: the login still stands. Provider error text may carry account data.
    console.warn('[native-account] codex rate-limit read unavailable');
    return undefined;
  });
  clearTimeout(timer);
  // A sparse `account/rateLimits/updated` during the probe is newer than the read.
  const readSnapshot = (response as { rateLimits?: RateLimitSnapshot } | undefined)?.rateLimits;
  const live = updated() as RateLimitSnapshot | undefined;
  const windows = codexRateLimitWindows({
    primary: live?.primary ?? readSnapshot?.primary,
    secondary: live?.secondary ?? readSnapshot?.secondary,
  });
  return windows.length
    ? { quota: { windows, source: 'native-rpc', observedAt: new Date().toISOString() } }
    : {};
}

export function codexAccountState(value: unknown): NativeAccountState {
  const result = accountObject(value);
  if (result.account === null)
    return result.requiresOpenaiAuth === true
      ? signedOutAccount()
      : { ...unavailableAccount(), reason: 'native-auth-unavailable' };
  const account = accountObject(result.account);
  if (account.type === 'apiKey')
    return { login: 'authenticated', mode: 'api', identityQuality: 'unavailable' };
  if (account.type === 'amazonBedrock')
    return { login: 'authenticated', mode: 'other', identityQuality: 'unavailable' };
  if (account.type !== 'chatgpt') return { ...unavailableAccount(), reason: 'malformed-status' };
  const email = accountString(account.email);
  return {
    login: 'authenticated',
    mode: 'subscription',
    ...(email ? { identity: { email } } : {}),
    identityQuality: email ? 'display-only' : 'unavailable',
  };
}
export function observeCodexAccount(options: NativeAccountProbeOptions) {
  return observeNativeAccount('codex', 'codex', options, async (context) => {
    let exited = false;
    let cleanupConfirmed = false;
    let updatedRateLimits: unknown;
    const child = new JsonLineProcess(
      context.executable,
      ['app-server'],
      context,
      (message) => {
        if (message.method === 'account/rateLimits/updated')
          updatedRateLimits = (message.params as { rateLimits?: unknown } | undefined)?.rateLimits;
        if (message.id !== undefined && message.method)
          child.write({
            id: message.id,
            error: {
              code: -32601,
              message: 'Account observation does not implement client operations',
            },
          });
      },
      (_error, stopped) => {
        exited = true;
        cleanupConfirmed = stopped;
      },
    );
    return accountProtocolProbe(
      child,
      async () => {
        await child.request('initialize', {
          clientInfo: { name: 'farmslot-account-status', version: '1' },
          capabilities: { experimentalApi: true },
        });
        child.write({ method: 'initialized', params: {} });
        const state = codexAccountState(
          await child.request('account/read', { refreshToken: false }),
        );
        // API-key logins have no plan windows; signed-out seats have no account to read.
        if (!options.quota || state.login === 'signed-out' || state.mode === 'api') return state;
        const quota = await codexSeatQuota(
          () => child.request('account/rateLimits/read', { excludeResetCreditDetails: true }),
          () => updatedRateLimits,
        );
        return { ...state, ...quota };
      },
      () => exited && cleanupConfirmed,
    );
  });
}
