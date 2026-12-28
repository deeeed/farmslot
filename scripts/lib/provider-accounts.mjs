/**
 * Node-local provider subscription accounts (paths + ledger + active profile).
 * Used by the observability installer and provider-account-cli on the execution host.
 * Paths expand against THIS machine's home — never the gateway's.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const AMBIENT_ACCOUNT_LABEL = 'ambient';
export const DEFAULT_SESSION_COOLING_MS = 5 * 60 * 60 * 1000;
export const DEFAULT_EXTENDED_COOLING_MS = 7 * 24 * 60 * 60 * 1000;

export function expandTilde(p) {
  if (p === '~' || (typeof p === 'string' && p.startsWith('~/'))) {
    return path.join(os.homedir(), p.slice(1));
  }
  return p;
}

export function farmslotHomeFromEnv(env = process.env) {
  const fromEnv = env.FARMSLOT_HOME?.trim();
  if (fromEnv) return expandTilde(fromEnv);
  return path.join(os.homedir(), '.farmslot');
}

// The gateway exports FarmPaths.config. Standalone migrated helpers ask the CLI.
function configRoot(home) {
  if (home === farmslotHomeFromEnv() && process.env.FARMSLOT_CONFIG_DIR?.trim()) {
    return expandTilde(process.env.FARMSLOT_CONFIG_DIR.trim());
  }
  if (!fs.existsSync(path.join(home, 'config/instance.json'))) return home;
  if (!process.env.FARMSLOT_CLI) {
    throw new Error(
      'Export FARMSLOT_CONFIG_DIR from FarmPaths or set FARMSLOT_CLI to resolve paths get config',
    );
  }
  return execFileSync(
    expandTilde(process.env.FARMSLOT_CLI),
    ['paths', '--home', home, 'get', 'config'],
    { encoding: 'utf8' },
  ).trim();
}

export function providerAccountsConfigPath(home = farmslotHomeFromEnv()) {
  return path.join(configRoot(home), 'provider-accounts.json');
}

export function activeProviderAccountsPath(home = farmslotHomeFromEnv()) {
  return path.join(configRoot(home), 'active-provider-accounts.json');
}

export function exhaustionLedgerPath(home = farmslotHomeFromEnv()) {
  return path.join(configRoot(home), 'provider-usage-exhaustion.json');
}

export function ambientCodexAuthPath() {
  return path.join(os.homedir(), '.codex', 'auth.json');
}

function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return null;
  return JSON.parse(raw);
}

export function loadProviderAccountsConfig(home = farmslotHomeFromEnv()) {
  const filePath = providerAccountsConfigPath(home);
  const data = readJsonIfExists(filePath);
  if (!data) return null;
  if (data.version !== 1 || typeof data.accounts !== 'object' || data.accounts === null) {
    throw new Error(
      `Invalid provider-accounts.json at ${filePath}: expected version 1 with accounts map`,
    );
  }
  return data;
}

/** { version: 1, profiles: { codex: "label" } } — node-local active seat without editing account map. */
export function loadActiveProviderProfiles(home = farmslotHomeFromEnv()) {
  const fromFile = readJsonIfExists(activeProviderAccountsPath(home));
  if (fromFile?.profiles && typeof fromFile.profiles === 'object') {
    return fromFile.profiles;
  }
  const config = loadProviderAccountsConfig(home);
  if (config?.activeProfiles && typeof config.activeProfiles === 'object') {
    return config.activeProfiles;
  }
  return {};
}

export function saveActiveProviderProfile(provider, label, home = farmslotHomeFromEnv()) {
  const filePath = activeProviderAccountsPath(home);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const existing = readJsonIfExists(filePath) || { version: 1, profiles: {} };
  const profiles = {
    ...(existing.profiles && typeof existing.profiles === 'object' ? existing.profiles : {}),
    [provider]: label,
  };
  fs.writeFileSync(filePath, `${JSON.stringify({ version: 1, profiles }, null, 2)}\n`, 'utf8');
  return profiles;
}

/**
 * Runner home that reads exactly this credential. Dispatch links any bound file as `auth.json`,
 * so a file with another name gets its own home with that link instead of a neighbour's login.
 */
function credentialHome(authPath, root) {
  const source = path.resolve(expandTilde(authPath));
  if (path.basename(source) === 'auth.json') return path.dirname(source);
  if (!fs.existsSync(source)) return null;
  const key = createHash('sha256').update(source).digest('hex').slice(0, 16);
  const directory = path.join(root, 'seat-homes', key);
  const link = path.join(directory, 'auth.json');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(link, { throwIfNoEntry: false })) fs.symlinkSync(source, link);
  // A runner may replace the link with its own file; that copy no longer follows the credential.
  return fs.lstatSync(link).isSymbolicLink() ? directory : null;
}

const NATIVE_PROFILE_SCOPES = new Set(['personal', 'work', 'org']);

function activeNativeProfilesForProvider(config, provider) {
  return Object.entries(config?.nativeProfiles ?? {})
    .flatMap(([label, profile]) => {
      if (
        profile?.runner !== provider ||
        profile.state !== 'active' ||
        typeof profile.directory !== 'string'
      ) {
        return [];
      }
      const scope = NATIVE_PROFILE_SCOPES.has(profile.scope) ? profile.scope : undefined;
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

/** Seats configured for a runner, one per label: credential accounts, then active native profiles. */
export function configuredProviderSeats(provider, home = farmslotHomeFromEnv()) {
  const config = loadProviderAccountsConfig(home);
  const root = path.dirname(providerAccountsConfigPath(home));
  const accounts = Object.entries(config?.accounts ?? {}).flatMap(([label, def]) =>
    def?.provider === provider && typeof def.authPath === 'string'
      ? [{ label, directory: credentialHome(def.authPath, root), kind: 'account' }]
      : [],
  );
  const profiles = activeNativeProfilesForProvider(config, provider)
    .filter((profile) => !accounts.some((account) => account.label === profile.label))
    .map((profile) => ({ ...profile, kind: 'native-profile' }));
  return [...accounts, ...profiles];
}

export function coolingDurations(config) {
  return {
    sessionMs: config?.cooling?.sessionMs ?? DEFAULT_SESSION_COOLING_MS,
    extendedMs: config?.cooling?.extendedMs ?? DEFAULT_EXTENDED_COOLING_MS,
  };
}

/**
 * Resolve order:
 * 1. forcedLabel
 * 2. slotBindings[slotId]
 * 3. activeProfiles[provider] (file or config)
 * 4. ambient
 */
export function resolveProviderAccountForSlot({
  slotId,
  provider = 'codex',
  forcedLabel = null,
  home = farmslotHomeFromEnv(),
  config: configIn,
} = {}) {
  const config = configIn === undefined ? loadProviderAccountsConfig(home) : configIn;
  const active = loadActiveProviderProfiles(home);

  if (!config) {
    if (forcedLabel && forcedLabel !== AMBIENT_ACCOUNT_LABEL) {
      throw new Error(
        `Provider account binding for slot '${slotId}' names unknown label '${forcedLabel}' (no provider-accounts.json; known labels: none)`,
      );
    }
    return {
      label: AMBIENT_ACCOUNT_LABEL,
      provider,
      authPath: ambientCodexAuthPath(),
      ambient: true,
      source: 'ambient-no-config',
    };
  }

  const knownLabels = Object.keys(config.accounts);
  const rawSlotBinding = config.slotBindings?.[slotId]?.trim() || null;
  const slotBindingForOtherProvider =
    rawSlotBinding !== null &&
    rawSlotBinding !== AMBIENT_ACCOUNT_LABEL &&
    ((config.accounts[rawSlotBinding] && config.accounts[rawSlotBinding].provider !== provider) ||
      (!config.accounts[rawSlotBinding] &&
        config.nativeProfiles?.[rawSlotBinding] &&
        config.nativeProfiles[rawSlotBinding].runner !== provider));
  const slotBinding = slotBindingForOtherProvider ? null : rawSlotBinding;
  const boundLabel =
    (forcedLabel && String(forcedLabel).trim()) || slotBinding || active[provider]?.trim() || null;

  // Selection feeds the implicit ambient label back as a forced label. Native
  // profile registrations can create this file without defining legacy accounts.
  if (boundLabel === AMBIENT_ACCOUNT_LABEL && !Object.hasOwn(config.accounts, boundLabel)) {
    return {
      label: AMBIENT_ACCOUNT_LABEL,
      provider,
      authPath: ambientCodexAuthPath(),
      ambient: true,
      source: 'ambient-default',
    };
  }

  if (!boundLabel) {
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
        source: 'ambient-matching-account',
      };
    }
    return {
      label: AMBIENT_ACCOUNT_LABEL,
      provider,
      authPath: ambientCodexAuthPath(),
      ambient: true,
      source: 'ambient-default',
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
        source: forcedLabel
          ? 'forced-label'
          : config.slotBindings?.[slotId]
            ? 'slot-binding'
            : active[provider]
              ? 'active-profile'
              : 'native-profile',
      };
    }
    throw new Error(
      `Provider account binding for slot '${slotId}' names unknown label '${boundLabel}' (known labels: ${knownLabels.join(', ') || 'none'})`,
    );
  }
  if (def.provider !== provider) {
    throw new Error(
      `Provider account '${boundLabel}' is provider '${def.provider}', expected '${provider}' for slot '${slotId}'`,
    );
  }
  const authPath = expandTilde(def.authPath);
  return {
    label: boundLabel,
    provider: def.provider,
    authPath,
    ambient: authPath === ambientCodexAuthPath(),
    source: forcedLabel
      ? 'forced-label'
      : config.slotBindings?.[slotId]
        ? 'slot-binding'
        : active[provider]
          ? 'active-profile'
          : 'unknown',
  };
}

export function providerFailoverCandidates({
  provider = 'codex',
  home = farmslotHomeFromEnv(),
  config: configIn,
  exclude = [],
} = {}) {
  const config = configIn === undefined ? loadProviderAccountsConfig(home) : configIn;
  const excluded = new Set(exclude);
  if (!config) {
    return excluded.has(AMBIENT_ACCOUNT_LABEL) ? [] : [AMBIENT_ACCOUNT_LABEL];
  }
  const namedAccounts = Object.entries(config.accounts)
    .filter(([, def]) => def.provider === provider)
    .map(([label]) => label);
  const accountSet = new Set(namedAccounts);
  const nativeProfiles = activeNativeProfilesForProvider(config, provider)
    .map((profile) => profile.label)
    .filter((label) => !accountSet.has(label));
  const nativeSet = new Set(nativeProfiles);
  const named = [...namedAccounts, ...nativeProfiles];
  const defaultPool = namedAccounts.length
    ? named
    : nativeProfiles.length
      ? [AMBIENT_ACCOUNT_LABEL, ...nativeProfiles]
      : [AMBIENT_ACCOUNT_LABEL];
  const belongsToProvider = (label) => {
    if (label === AMBIENT_ACCOUNT_LABEL && !Object.hasOwn(config.accounts, label)) return true;
    if (nativeSet.has(label)) return true;
    const def = config.accounts[label];
    return Boolean(def && def.provider === provider);
  };
  const configuredForProvider = config.failoverPool?.filter(belongsToProvider);
  const pool =
    config.failoverPool === undefined
      ? defaultPool
      : config.failoverPool.length === 0
        ? []
        : configuredForProvider.length > 0
          ? configuredForProvider
          : defaultPool;
  return pool.filter((label) => {
    if (excluded.has(label)) return false;
    return belongsToProvider(label);
  });
}

export function loadExhaustionLedger(home = farmslotHomeFromEnv()) {
  const filePath = exhaustionLedgerPath(home);
  try {
    const data = readJsonIfExists(filePath);
    if (!data || data.version !== 1 || typeof data.entries !== 'object' || !data.entries) {
      return { version: 1, entries: {} };
    }
    return data;
  } catch {
    return { version: 1, entries: {} };
  }
}

export function saveExhaustionLedger(ledger, home = farmslotHomeFromEnv()) {
  const filePath = exhaustionLedgerPath(home);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
}

export function isAccountExhausted(
  label,
  { home = farmslotHomeFromEnv(), now = Date.now, ledger } = {},
) {
  const book = ledger ?? loadExhaustionLedger(home);
  const entry = book.entries[label];
  if (!entry) return false;
  return Date.parse(entry.expiresAt) > now();
}

export function earliestExhaustionExpiry(labels, { home = farmslotHomeFromEnv(), ledger } = {}) {
  const book = ledger ?? loadExhaustionLedger(home);
  let earliest = null;
  let earliestIso = null;
  for (const label of labels) {
    const entry = book.entries[label];
    if (!entry) continue;
    const t = Date.parse(entry.expiresAt);
    if (Number.isNaN(t)) continue;
    if (earliest === null || t < earliest) {
      earliest = t;
      earliestIso = entry.expiresAt;
    }
  }
  return earliestIso;
}

export function markAccountExhausted({
  label,
  provider = 'codex',
  resetsAt = null,
  home = farmslotHomeFromEnv(),
  now = Date.now,
  config: configIn,
  ledger: ledgerIn,
} = {}) {
  const nowMs = typeof now === 'function' ? now() : now;
  const config = configIn === undefined ? loadProviderAccountsConfig(home) : configIn;
  const { sessionMs, extendedMs } = coolingDurations(config);
  const ledger = ledgerIn ?? loadExhaustionLedger(home);
  const prev = ledger.entries[label];
  let tier = 'session';
  if (prev) {
    const prevExpiry = Date.parse(prev.expiresAt);
    const expired = !Number.isNaN(prevExpiry) && prevExpiry <= nowMs;
    if (expired && !prev.hadSuccessSinceExhaustion) {
      tier = 'extended';
    } else if (!expired && prev.tier === 'extended') {
      tier = 'extended';
    }
  }
  const duration = tier === 'extended' ? extendedMs : sessionMs;
  // Exact provider reset wins over fixed estimates; between active provider windows keep the longer one.
  const resetMs = resetsAt ? Date.parse(resetsAt) : Number.NaN;
  const providerExpiry = Number.isFinite(resetMs) && resetMs > nowMs;
  const candidateMs = providerExpiry ? resetMs : nowMs + duration;
  const candidateSource = providerExpiry ? 'provider' : 'fixed';
  const prevMs = prev ? Date.parse(prev.expiresAt) : Number.NaN;
  const prevSource = prev?.expirySource ?? 'fixed';
  const keepPrev =
    Number.isFinite(prevMs) &&
    prevMs > nowMs &&
    !(candidateSource === 'provider' && prevSource === 'fixed') &&
    (prevMs > candidateMs || (prevSource === 'provider' && candidateSource === 'fixed'));
  const entry = {
    label,
    provider,
    tier,
    exhaustedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(keepPrev ? prevMs : candidateMs).toISOString(),
    expirySource: keepPrev ? prevSource : candidateSource,
    hadSuccessSinceExhaustion: false,
  };
  ledger.entries[label] = entry;
  saveExhaustionLedger(ledger, home);
  return entry;
}

export function recordAccountSuccess({ label, provider, home = farmslotHomeFromEnv() } = {}) {
  const ledger = loadExhaustionLedger(home);
  const entry = ledger.entries[label];
  if (!entry || (provider && entry.provider !== provider)) return;
  delete ledger.entries[label];
  saveExhaustionLedger(ledger, home);
}

export function filterEligibleLabels(labels, opts = {}) {
  return labels.filter((label) => !isAccountExhausted(label, opts));
}

export function listEligibleLabels({
  provider = 'codex',
  home = farmslotHomeFromEnv(),
  exclude = [],
  now = Date.now,
} = {}) {
  const candidates = providerFailoverCandidates({ provider, home, exclude });
  return filterEligibleLabels(candidates, { home, now });
}
