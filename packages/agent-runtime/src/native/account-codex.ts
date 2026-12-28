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
  ACCOUNT_RESET_OUTCOMES,
  type AccountResetCredits,
  accountResetCredits,
  canonicalAccountIdentity,
  type NativeAccountResetResult,
  quotaAvailable,
} from '@farmslot/protocol';

import {
  accountObject,
  accountProtocolProbe,
  accountString,
  observeNativeAccount,
  signedOutAccount,
  unavailableAccount,
} from './account-common.js';
import { codexRateLimitWindows } from './account-quota.js';
import type {
  NativeAccountProbeOptions,
  NativeAccountResetOptions,
  NativeAccountState,
} from './account-types.js';
import { JsonLineProcess, NativeRequestRefused } from './process.js';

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

/** `rateLimitResetCredits` of `account/rateLimits/read`; `credits` is null without details. */
function codexResetCredits(value: unknown): AccountResetCredits | undefined {
  const summary = value as { availableCount?: unknown; credits?: unknown } | null | undefined;
  return accountResetCredits({
    availableCount: summary?.availableCount,
    ...(Array.isArray(summary?.credits)
      ? { options: summary.credits.filter((credit) => credit?.status === 'available') }
      : {}),
  });
}

async function within<T>(request: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

interface CodexRateLimits {
  rateLimits?: RateLimitSnapshot;
  rateLimitResetCredits?: unknown;
  accountId?: unknown;
}

/** One initialized `codex app-server`, limited to its account methods. */
class CodexAccountServer {
  /** `account/rateLimits/updated` of the read in progress, which it is newer than. */
  private updated?: RateLimitSnapshot;

  constructor(private readonly child: JsonLineProcess) {}

  receive(message: Record<string, unknown>): void {
    if (message.method === 'account/rateLimits/updated')
      this.updated = (message.params as { rateLimits?: RateLimitSnapshot } | undefined)?.rateLimits;
    if (message.id !== undefined && message.method)
      this.child.write({
        id: message.id,
        error: {
          code: -32601,
          message: 'Account observation does not implement client operations',
        },
      });
  }

  private takeUpdate(): RateLimitSnapshot | undefined {
    const { updated } = this;
    this.updated = undefined;
    return updated;
  }

  async start(): Promise<void> {
    await this.child.request('initialize', {
      clientInfo: { name: 'farmslot-account-status', version: '1' },
      capabilities: { experimentalApi: true },
    });
    this.child.write({ method: 'initialized', params: {} });
  }

  /** Login, and live quota when asked for; quota is absent when the account cannot report one. */
  async state({
    quota,
    resetDetails,
  }: Pick<NativeAccountProbeOptions, 'quota' | 'resetDetails'>): Promise<NativeAccountState> {
    const state = codexAccountState(
      await this.child.request('account/read', { refreshToken: false }),
    );
    // API-key logins have no plan windows; signed-out seats have no account to read.
    if (!quota || state.login === 'signed-out' || state.mode === 'api') return state;
    this.takeUpdate();
    const response = (await within(
      this.child.request('account/rateLimits/read', { excludeResetCreditDetails: !resetDetails }),
      RATE_LIMIT_READ_TIMEOUT_MS,
    ).catch(() => {
      // Quota is advisory: the login still stands. Provider error text may carry account data.
      console.warn('[native-account] codex rate-limit read unavailable');
      return undefined;
    })) as CodexRateLimits | undefined;
    const updated = this.takeUpdate();
    const windows = codexRateLimitWindows({
      primary: updated?.primary ?? response?.rateLimits?.primary,
      secondary: updated?.secondary ?? response?.rateLimits?.secondary,
    });
    const resetCredits = codexResetCredits(response?.rateLimitResetCredits);
    const accountId = accountString(response?.accountId);
    return {
      ...state,
      ...(accountId ? { identity: { ...state.identity, accountId } } : {}),
      ...(windows.length
        ? {
            quota: {
              windows,
              source: 'native-rpc',
              observedAt: new Date().toISOString(),
              ...(resetCredits ? { resetCredits } : {}),
            },
          }
        : {}),
    };
  }

  consumeReset(idempotencyKey: string, creditId: string | undefined): Promise<unknown> {
    return this.child.request('account/rateLimitResetCredit/consume', {
      idempotencyKey,
      ...(creditId ? { creditId } : {}),
    });
  }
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
function withCodexAccountServer(
  options: NativeAccountProbeOptions,
  probe: (server: CodexAccountServer) => Promise<NativeAccountState>,
) {
  return observeNativeAccount('codex', 'codex', options, async (context) => {
    let exited = false;
    let cleanupConfirmed = false;
    const child = new JsonLineProcess(
      context.executable,
      ['app-server'],
      context,
      (message) => server.receive(message),
      (_error, stopped) => {
        exited = true;
        cleanupConfirmed = stopped;
      },
    );
    const server = new CodexAccountServer(child);
    return accountProtocolProbe(
      child,
      async () => {
        await server.start();
        return probe(server);
      },
      () => exited && cleanupConfirmed,
    );
  });
}

export function observeCodexAccount(options: NativeAccountProbeOptions) {
  return withCodexAccountServer(options, (server) => server.state(options));
}

const RESET_TIMEOUT_MS = 30_000;
/** The provider can answer the first read after a reset from before it. */
const RESET_REREAD_DELAYS_MS = [0, 750, 1_500];

/** JSON-RPC codes the app-server answers with before it contacts the provider. */
function refusedBeforeSending(error: unknown): boolean {
  if (!(error instanceof NativeRequestRefused)) return false;
  const { code } = JSON.parse(error.message) as { code?: unknown };
  return code === -32600 || code === -32601 || code === -32602;
}

/**
 * Spends one banked reset of the login the operator confirmed, in the same app-server process that
 * just named that login, then reads the limits again. Any failure after sending is `unknown`: the
 * credit may be spent, and only a retry with the same key is safe.
 */
export async function useCodexReset(
  options: NativeAccountResetOptions,
): Promise<NativeAccountResetResult> {
  let result: NativeAccountResetResult = { status: 'refused', reason: 'unavailable' };
  await withCodexAccountServer(options, async (server) => {
    const read = { quota: true };
    const before = await server.state(read);
    // Without the quota read the workspace is unknown, so the login cannot be compared.
    if (before.login !== 'authenticated' || !before.quota) return before;
    const matches = (state: NativeAccountState) =>
      canonicalAccountIdentity('codex', state.identity ?? {}) === options.expectedIdentity;
    if (!matches(before)) {
      result = { status: 'refused', reason: 'identity-changed' };
      return before;
    }
    result = { status: 'unknown' };
    let answer: unknown;
    try {
      answer = await within(
        server.consumeReset(options.idempotencyKey, options.creditId),
        options.timeoutMs ?? RESET_TIMEOUT_MS,
      );
    } catch (error) {
      if (refusedBeforeSending(error)) result = { status: 'refused', reason: 'unsupported' };
      return before;
    }
    const reported = (answer as { outcome?: unknown } | null)?.outcome;
    const outcome = ACCOUNT_RESET_OUTCOMES.find((known) => known === reported);
    if (!outcome) return before;
    result = { status: 'answered', outcome };
    const applied = outcome === 'reset' || outcome === 'alreadyRedeemed';
    let after = before;
    for (const delay of applied ? RESET_REREAD_DELAYS_MS : [0]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      after = await server.state(read);
      if (after.quota && matches(after)) result = { ...result, quota: after.quota };
      if (result.quota && quotaAvailable(result.quota.windows)) break;
    }
    return after;
  });
  return result;
}
