/**
 * Operator-local provider subscription accounts (Codex auth homes, etc.).
 *
 * Lives under currentFarmPaths('node').config — never pool JSON / slot-config (ruling 2).
 * Missing config → every slot resolves to the ambient provider home.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import {
  isNativeProfileScope,
  type NativeProfileScope,
  nativeProfileScopeToPrivacyTier,
  type PrivacyTier,
  privacyTierAllows,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

export const AMBIENT_ACCOUNT_LABEL = 'ambient';
export const DEFAULT_SESSION_COOLING_MS = 5 * 60 * 60 * 1000; // 5 hours
export const DEFAULT_EXTENDED_COOLING_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export type ProviderKind = 'codex' | string;

export interface ProviderAccountDef {
  provider: ProviderKind;
  /** Absolute or ~/ path to the credential file (e.g. auth.json). */
  authPath: string;
}

export interface ProviderNativeProfileEntry {
  runner?: unknown;
  directory?: unknown;
  state?: unknown;
  scope?: unknown;
  failoverPriority?: unknown;
}

export interface ProviderAccountsConfig {
  version: 1;
  accounts: Record<string, ProviderAccountDef>;
  /** slotId → account label */
  slotBindings?: Record<string, string>;
  /**
   * Default active profile per provider on this machine when no slot binding
   * and no forced label. Prefer the sibling file `active-provider-accounts.json`
   * for node-local seat switches without rewriting the account map.
   */
  activeProfiles?: Record<string, string>;
  /** Ordered failover candidates (labels). Default: all accounts for the provider. */
  failoverPool?: string[];
  /** Native runner profiles (owned by agent-runtime); unified into seat & failover discovery. */
  nativeProfiles?: Record<string, ProviderNativeProfileEntry>;
  cooling?: {
    sessionMs?: number;
    extendedMs?: number;
  };
  guard?: {
    enabled?: boolean;
    /** argv for subprocess, e.g. ["codexbar","guard","--provider","codex","--json","--fail-open"] */
    command?: string[];
    timeoutMs?: number;
    minRemainingPercent?: number;
  };
}

export interface ResolvedProviderAccount {
  label: string;
  provider: ProviderKind;
  authPath: string;
  ambient: boolean;
}

export function providerAccountsConfigPath(home = currentFarmPaths('node').config): string {
  return path.join(home, 'provider-accounts.json');
}

export function activeProviderAccountsPath(home = currentFarmPaths('node').config): string {
  return path.join(home, 'active-provider-accounts.json');
}

function expandTilde(p: string): string {
  if (p === '~' || p.startsWith('~/')) return path.join(homedir(), p.slice(1));
  return p;
}

export function ambientCodexAuthPath(): string {
  return path.join(homedir(), '.codex', 'auth.json');
}

export function loadProviderAccountsConfig(
  home = currentFarmPaths('node').config,
): ProviderAccountsConfig | null {
  const filePath = providerAccountsConfigPath(home);
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, 'utf8').trim();
  if (!raw) return null;
  const data = JSON.parse(raw) as ProviderAccountsConfig;
  if (data.version !== 1 || typeof data.accounts !== 'object' || data.accounts === null) {
    throw new Error(
      `Invalid provider-accounts.json at ${filePath}: expected version 1 with accounts map`,
    );
  }
  return data;
}

/**
 * Node-local active seat map. Prefer `active-provider-accounts.json` so a node
 * can switch seats without rewriting the full account inventory.
 */
export function loadActiveProviderProfiles(
  home = currentFarmPaths('node').config,
): Record<string, string> {
  const filePath = activeProviderAccountsPath(home);
  if (existsSync(filePath)) {
    try {
      const raw = readFileSync(filePath, 'utf8').trim();
      if (raw) {
        const data = JSON.parse(raw) as { profiles?: Record<string, string> };
        if (data.profiles && typeof data.profiles === 'object') return data.profiles;
      }
    } catch {
      // Fall through to config-embedded activeProfiles.
    }
  }
  const config = loadProviderAccountsConfig(home);
  return config?.activeProfiles ?? {};
}

/** One configured seat: an operator label and the runner home its login lives in. */
export interface ConfiguredProviderSeat {
  label: string;
  /** Null when the credential file is missing, so it cannot be probed. */
  directory: string | null;
  /** Distinguish legacy `accounts` credential-homes (symlinked auth.json) from native profiles. */
  kind?: 'account' | 'native-profile';
  scope?: NativeProfileScope;
  failoverPriority?: number;
}

/**
 * Runner home that reads exactly this credential. Dispatch links any bound file as `auth.json`,
 * so a file with another name gets its own home with that link instead of a neighbour's login.
 */
function credentialHome(authPath: string, home: string): string | null {
  const source = path.resolve(expandTilde(authPath));
  if (path.basename(source) === 'auth.json') return path.dirname(source);
  if (!existsSync(source)) return null;
  const key = createHash('sha256').update(source).digest('hex').slice(0, 16);
  const directory = path.join(home, 'seat-homes', key);
  const link = path.join(directory, 'auth.json');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(link, { throwIfNoEntry: false })) symlinkSync(source, link);
  // A runner may replace the link with its own file; that copy no longer follows the credential.
  return lstatSync(link).isSymbolicLink() ? directory : null;
}

function activeNativeProfilesForProvider(
  config: ProviderAccountsConfig | null | undefined,
  provider: string,
): Array<{
  label: string;
  directory: string;
  scope?: NativeProfileScope;
  failoverPriority?: number;
}> {
  return Object.entries(config?.nativeProfiles ?? {})
    .flatMap(([label, profile]) => {
      if (
        profile.runner !== provider ||
        profile.state !== 'active' ||
        typeof profile.directory !== 'string'
      )
        return [];
      const scope = isNativeProfileScope(profile.scope) ? profile.scope : undefined;
      const failoverPriority =
        typeof profile.failoverPriority === 'number' && Number.isFinite(profile.failoverPriority)
          ? profile.failoverPriority
          : undefined;
      return [
        {
          label,
          directory: profile.directory,
          ...(scope ? { scope } : {}),
          ...(failoverPriority !== undefined ? { failoverPriority } : {}),
        },
      ];
    })
    .sort(
      (a, b) =>
        (a.failoverPriority ?? Number.MAX_SAFE_INTEGER) -
        (b.failoverPriority ?? Number.MAX_SAFE_INTEGER),
    );
}

/**
 * Seats configured for a runner on this host, one per label: credential accounts, then active
 * native profiles. Dispatch resolves labels through accounts, so an account wins a shared label.
 * Mirrors scripts/lib/provider-accounts.mjs.
 */
export function configuredProviderSeats(
  provider: string,
  home = currentFarmPaths('node').config,
): ConfiguredProviderSeat[] {
  const config = loadProviderAccountsConfig(home);
  const accounts: ConfiguredProviderSeat[] = Object.entries(config?.accounts ?? {}).flatMap(
    ([label, def]) =>
      def.provider === provider && typeof def.authPath === 'string'
        ? [{ label, directory: credentialHome(def.authPath, home), kind: 'account' as const }]
        : [],
  );
  const profiles: ConfiguredProviderSeat[] = activeNativeProfilesForProvider(config, provider)
    .filter((profile) => !accounts.some((account) => account.label === profile.label))
    .map((profile) => ({
      label: profile.label,
      directory: profile.directory,
      kind: 'native-profile' as const,
      ...(profile.scope ? { scope: profile.scope } : {}),
      ...(profile.failoverPriority !== undefined
        ? { failoverPriority: profile.failoverPriority }
        : {}),
    }));
  return [...accounts, ...profiles];
}

export function coolingDurations(config: ProviderAccountsConfig | null): {
  sessionMs: number;
  extendedMs: number;
} {
  return {
    sessionMs: config?.cooling?.sessionMs ?? DEFAULT_SESSION_COOLING_MS,
    extendedMs: config?.cooling?.extendedMs ?? DEFAULT_EXTENDED_COOLING_MS,
  };
}

export function resolveSlotBindingForProvider(
  config: ProviderAccountsConfig,
  slotId: string,
  provider: ProviderKind,
): string | null {
  const raw = config.slotBindings?.[slotId]?.trim() || null;
  if (!raw || raw === AMBIENT_ACCOUNT_LABEL) return raw;
  const account = config.accounts[raw];
  if (account) return account.provider === provider ? raw : null;
  const native = config.nativeProfiles?.[raw];
  if (native) return native.runner === provider ? raw : null;
  return raw;
}

/**
 * Resolve the account a slot should launch under for a provider.
 * Missing config → ambient home. Unknown binding label → throw (slot id + known labels).
 */
export function resolveProviderAccountForSlot(options: {
  slotId: string;
  provider?: ProviderKind;
  /** Forced label (failover rebind). */
  forcedLabel?: string | null;
  home?: string;
  config?: ProviderAccountsConfig | null;
}): ResolvedProviderAccount {
  const provider = options.provider ?? 'codex';
  const home = options.home ?? currentFarmPaths('node').config;
  const config = options.config === undefined ? loadProviderAccountsConfig(home) : options.config;

  if (!config) {
    if (options.forcedLabel && options.forcedLabel !== AMBIENT_ACCOUNT_LABEL) {
      throw new Error(
        `Provider account binding for slot '${options.slotId}' names unknown label '${options.forcedLabel}' (no provider-accounts.json; known labels: none)`,
      );
    }
    return {
      label: AMBIENT_ACCOUNT_LABEL,
      provider,
      authPath: ambientCodexAuthPath(),
      ambient: true,
    };
  }

  const knownLabels = Object.keys(config.accounts);
  const activeProfiles = loadActiveProviderProfiles(home);
  const slotBinding = resolveSlotBindingForProvider(config, options.slotId, provider);
  const boundLabel =
    options.forcedLabel?.trim() || slotBinding || activeProfiles[provider]?.trim() || null;

  // Selection feeds the implicit ambient label back as a forced label. Native
  // profile registrations can create this file without defining legacy accounts.
  if (boundLabel === AMBIENT_ACCOUNT_LABEL && !Object.hasOwn(config.accounts, boundLabel)) {
    return {
      label: AMBIENT_ACCOUNT_LABEL,
      provider,
      authPath: ambientCodexAuthPath(),
      ambient: true,
    };
  }

  if (!boundLabel) {
    // Config present but no binding/active profile → ambient for that provider if defined,
    // else ambient filesystem home.
    const ambientDef = Object.entries(config.accounts).find(
      ([, def]) =>
        def.provider === provider && expandTilde(def.authPath) === ambientCodexAuthPath(),
    );
    if (ambientDef) {
      return {
        label: ambientDef[0],
        provider,
        authPath: expandTilde(ambientDef[1].authPath),
        ambient: true,
      };
    }
    return {
      label: AMBIENT_ACCOUNT_LABEL,
      provider,
      authPath: ambientCodexAuthPath(),
      ambient: true,
    };
  }

  const def = config.accounts[boundLabel];
  if (!def) {
    const nativeProfile = activeNativeProfilesForProvider(config, provider).find(
      (profile) => profile.label === boundLabel,
    );
    if (nativeProfile) {
      return {
        label: boundLabel,
        provider,
        authPath:
          provider === 'codex'
            ? path.join(nativeProfile.directory, 'auth.json')
            : nativeProfile.directory,
        ambient: false,
      };
    }
    throw new Error(
      `Provider account binding for slot '${options.slotId}' names unknown label '${boundLabel}' (known labels: ${knownLabels.join(', ') || 'none'})`,
    );
  }
  if (def.provider !== provider) {
    throw new Error(
      `Provider account '${boundLabel}' is provider '${def.provider}', expected '${provider}' for slot '${options.slotId}'`,
    );
  }
  return {
    label: boundLabel,
    provider: def.provider,
    authPath: expandTilde(def.authPath),
    ambient: expandTilde(def.authPath) === ambientCodexAuthPath(),
  };
}

/** Ordered candidate labels for failover (same provider), unifying legacy accounts and nativeProfiles. */
export function providerFailoverCandidates(options: {
  provider?: ProviderKind;
  home?: string;
  config?: ProviderAccountsConfig | null;
  exclude?: Iterable<string>;
  /** When provided, only seats whose privacy tier is allowed by `privacyTier` are returned. */
  privacyTier?: PrivacyTier;
}): string[] {
  const provider = options.provider ?? 'codex';
  const home = options.home ?? currentFarmPaths('node').config;
  const config = options.config === undefined ? loadProviderAccountsConfig(home) : options.config;
  const excluded = new Set(options.exclude ?? []);
  const tierAllows = (scope?: NativeProfileScope) =>
    options.privacyTier === undefined ||
    privacyTierAllows(options.privacyTier, nativeProfileScopeToPrivacyTier(scope));

  if (!config) {
    if (excluded.has(AMBIENT_ACCOUNT_LABEL) || !tierAllows(undefined)) return [];
    return [AMBIENT_ACCOUNT_LABEL];
  }

  const namedAccounts = Object.entries(config.accounts)
    .filter(([, def]) => def.provider === provider)
    .map(([label]) => label);
  const accountSet = new Set(namedAccounts);
  const nativeProfileList = activeNativeProfilesForProvider(config, provider).filter(
    (profile) => !accountSet.has(profile.label),
  );
  const nativeByLabel = new Map(nativeProfileList.map((profile) => [profile.label, profile]));
  const nativeProfiles = nativeProfileList.map((profile) => profile.label);
  const named = [...namedAccounts, ...nativeProfiles];
  const defaultPool = namedAccounts.length
    ? named
    : nativeProfiles.length
      ? [AMBIENT_ACCOUNT_LABEL, ...nativeProfiles]
      : [AMBIENT_ACCOUNT_LABEL];
  const belongsToProvider = (label: string): boolean => {
    if (label === AMBIENT_ACCOUNT_LABEL && !Object.hasOwn(config.accounts, label)) return true;
    if (nativeByLabel.has(label)) return true;
    const def = config.accounts[label];
    return Boolean(def && def.provider === provider);
  };
  const configuredForProvider = config.failoverPool?.filter(belongsToProvider);
  const pool =
    config.failoverPool === undefined
      ? defaultPool
      : config.failoverPool.length === 0
        ? []
        : configuredForProvider!.length > 0
          ? configuredForProvider!
          : defaultPool;

  return pool.filter((label) => {
    if (excluded.has(label)) return false;
    if (label === AMBIENT_ACCOUNT_LABEL && !Object.hasOwn(config.accounts, label)) {
      return tierAllows(undefined);
    }
    const native = nativeByLabel.get(label);
    if (native) return tierAllows(native.scope);
    const def = config.accounts[label];
    if (!def || def.provider !== provider) return false;
    return tierAllows(undefined);
  });
}

export function resolveProviderAccountByLabel(options: {
  label: string;
  slotId: string;
  provider?: ProviderKind;
  home?: string;
  config?: ProviderAccountsConfig | null;
}): ResolvedProviderAccount {
  return resolveProviderAccountForSlot({
    slotId: options.slotId,
    provider: options.provider,
    forcedLabel: options.label,
    home: options.home,
    config: options.config,
  });
}
