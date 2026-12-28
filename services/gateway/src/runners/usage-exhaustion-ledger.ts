/**
 * Persisted provider usage exhaustion ledger — survives gateway restarts.
 * Session tier (default 5h) escalates to extended (default 7d) on immediate re-exhaustion.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import {
  coolingDurations,
  loadProviderAccountsConfig,
  type ProviderAccountsConfig,
} from './provider-accounts.js';

export type ExhaustionTier = 'session' | 'extended';

export interface ExhaustionEntry {
  label: string;
  provider: string;
  /** Canonical account identity (`<provider>:<orgId|email>`) when known, for cross-node fencing. */
  accountIdentity?: string;
  /** The one quota pool that is spent, when the account meters model groups separately. */
  group?: string;
  /** Every pool the account reported with it; the account is out only when all are spent. */
  pools?: string[];
  tier: ExhaustionTier;
  exhaustedAt: string;
  expiresAt: string;
  /** `provider`: expiresAt is the provider's exact reset; `fixed`: tier cooling window. */
  expirySource?: 'provider' | 'fixed';
  /** True after a successful run since last exhaustion. */
  hadSuccessSinceExhaustion?: boolean;
}

export interface ExhaustionLedgerFile {
  version: 1;
  entries: Record<string, ExhaustionEntry>;
}

export type Clock = () => number;

function normalizedIdentityKeys(options: {
  accountIdentity?: string | null;
  accountIdentities?: readonly string[];
}): string[] {
  const keys = new Set<string>();
  const add = (value: string | null | undefined) => {
    const trimmed = value?.trim().toLowerCase();
    if (trimmed) keys.add(trimmed);
  };
  add(options.accountIdentity);
  for (const id of options.accountIdentities ?? []) add(id);
  return [...keys];
}

/** Pools of one label expire apart, so each has its own entry next to the whole-account one. */
function entryKey(label: string, group: string | undefined): string {
  return group ? `${label}|${group}` : label;
}

export function exhaustionLedgerPath(home = currentFarmPaths('node').config): string {
  return path.join(home, 'provider-usage-exhaustion.json');
}

export function loadExhaustionLedger(
  home = currentFarmPaths('node').config,
  options: { strict?: boolean } = {},
): ExhaustionLedgerFile {
  const filePath = exhaustionLedgerPath(home);
  if (!existsSync(filePath)) return { version: 1, entries: {} };
  try {
    const raw = readFileSync(filePath, 'utf8').trim();
    if (!raw) {
      if (options.strict) throw new Error('Empty exhaustion ledger');
      return { version: 1, entries: {} };
    }
    const data = JSON.parse(raw) as { version?: unknown; entries?: unknown };
    if (
      data.version !== 1 ||
      typeof data.entries !== 'object' ||
      !data.entries ||
      Array.isArray(data.entries)
    ) {
      if (options.strict) throw new Error('Invalid exhaustion ledger format');
      return { version: 1, entries: {} };
    }
    const entries: Record<string, ExhaustionEntry> = {};
    for (const [key, value] of Object.entries(data.entries)) {
      if (
        value &&
        typeof value === 'object' &&
        typeof (value as Partial<ExhaustionEntry>).label === 'string' &&
        typeof (value as Partial<ExhaustionEntry>).provider === 'string' &&
        typeof (value as Partial<ExhaustionEntry>).expiresAt === 'string'
      ) {
        entries[key] = value as ExhaustionEntry;
      }
    }
    return { version: 1, entries };
  } catch (err) {
    if (options.strict) throw err;
    // Corrupt ledger must not brick dispatch — start empty and let the next write repair it.
    return { version: 1, entries: {} };
  }
}

export function saveExhaustionLedger(
  ledger: ExhaustionLedgerFile,
  home = currentFarmPaths('node').config,
): void {
  const filePath = exhaustionLedgerPath(home);
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch (cleanupErr) {
      // Preserve the original write/rename failure while reporting cleanup issues.
      console.warn(
        `[usage-exhaustion-ledger] temp file cleanup failed: ${(cleanupErr as Error).message}`,
      );
    }
    throw err;
  }
}

export function activeExhaustionEntries(
  options: { provider?: string; home?: string; now?: Clock; ledger?: ExhaustionLedgerFile } = {},
): ExhaustionEntry[] {
  const nowMs = (options.now ?? Date.now)();
  const ledger = options.ledger ?? loadExhaustionLedger(options.home);
  return Object.values(ledger.entries).filter(
    (entry) =>
      (!options.provider || entry.provider === options.provider) &&
      Date.parse(entry.expiresAt) > nowMs,
  );
}

/**
 * Latest active entry of the matching account per pool; `undefined` keys a whole-account entry.
 * An entry matches by its label or its canonical identity.
 */
export function activeExhaustionByPool(
  keys: readonly string[],
  options: { provider?: string; home?: string; now?: Clock; ledger?: ExhaustionLedgerFile } = {},
): Map<string | undefined, ExhaustionEntry> {
  const nowMs = (options.now ?? Date.now)();
  const byPool = new Map<string | undefined, ExhaustionEntry>();
  const exact = new Set(keys.filter(Boolean));
  if (!exact.size) return byPool;
  const ledger = options.ledger ?? loadExhaustionLedger(options.home);
  const lowered = new Set(keys.map((k) => k.trim().toLowerCase()).filter(Boolean));
  const named = (key: string) => exact.has(key) || lowered.has(key);
  for (const [key, entry] of Object.entries(ledger.entries)) {
    if (!entry || typeof entry !== 'object') continue;
    const id =
      typeof entry.accountIdentity === 'string' ? entry.accountIdentity.trim().toLowerCase() : '';
    if (!named(entry.group ? entry.label : key) && !(id && lowered.has(id))) continue;
    if (options.provider && entry.provider !== options.provider) continue;
    const expiry = Date.parse(entry.expiresAt);
    if (!Number.isFinite(expiry) || expiry <= nowMs) continue;
    const best = byPool.get(entry.group);
    if (!best || expiry > Date.parse(best.expiresAt)) byPool.set(entry.group, entry);
  }
  return byPool;
}

/**
 * The entry that keeps an account from serving `group`, or undefined while it can. A whole-account
 * entry always does. A spent pool blocks only its own models; for a model of unknown pool the
 * account is blocked once every pool is spent, until the first of them refills.
 */
export function findActiveExhaustion(
  keys: readonly string[],
  options: {
    provider?: string;
    home?: string;
    now?: Clock;
    ledger?: ExhaustionLedgerFile;
    group?: string;
  } = {},
): ExhaustionEntry | undefined {
  const byPool = activeExhaustionByPool(keys, options);
  const account = byPool.get(undefined);
  if (account) return account;
  if (options.group) return byPool.get(options.group);
  const spent = [...byPool.values()];
  const pools = new Set(spent.flatMap((entry) => entry.pools ?? []));
  if (!pools.size || ![...pools].every((pool) => byPool.has(pool))) return undefined;
  return spent.sort((x, y) => Date.parse(x.expiresAt) - Date.parse(y.expiresAt))[0];
}

export function isAccountExhausted(
  label: string,
  options: {
    home?: string;
    now?: Clock;
    ledger?: ExhaustionLedgerFile;
    provider?: string;
    accountIdentity?: string | null;
    accountIdentities?: readonly string[];
    group?: string;
  } = {},
): boolean {
  const keys = [label, ...normalizedIdentityKeys(options)];
  return findActiveExhaustion(keys, options) !== undefined;
}

export function earliestExhaustionExpiry(
  labels: string[],
  options: { home?: string; ledger?: ExhaustionLedgerFile } = {},
): string | null {
  const ledger = options.ledger ?? loadExhaustionLedger(options.home);
  let earliest: number | null = null;
  let earliestIso: string | null = null;
  for (const label of labels) {
    const entry = ledger.entries[label];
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

/** A provider reset is honored only when it parses and lies in the future. */
export function providerResetExpiry(resetsAt: string | null | undefined, nowMs: number) {
  const at = resetsAt ? Date.parse(resetsAt) : Number.NaN;
  return Number.isFinite(at) && at > nowMs ? new Date(at).toISOString() : null;
}

/**
 * Mark an account exhausted. First hit → session tier; re-exhaustion on the first
 * dispatch after expiry with no intervening success → extended tier. An exact
 * provider `resetsAt` sets the expiry; the tier window applies only without one.
 * When canonical account identities (`claude:<orgId|email>`) are supplied, entries
 * are stored alongside the local label so sibling nodes fence immediately.
 */
export function markAccountExhausted(options: {
  label: string;
  provider?: string;
  /** Canonical account identity (`<provider>:<orgId|email>`) for cross-node fencing. */
  accountIdentity?: string | null;
  /** Additional canonical identity aliases (e.g. both orgId and email keys). */
  accountIdentities?: readonly string[];
  /** The spent pool and every pool of the account; omit both to fence the whole account. */
  group?: string;
  pools?: readonly string[];
  /** Exact provider ISO reset for the exhausted window, when reported. */
  resetsAt?: string | null;
  home?: string;
  now?: Clock;
  config?: ProviderAccountsConfig | null;
  ledger?: ExhaustionLedgerFile;
}): ExhaustionEntry {
  const home = options.home ?? currentFarmPaths('node').config;
  const nowMs = (options.now ?? Date.now)();
  const config = options.config === undefined ? loadProviderAccountsConfig(home) : options.config;
  const { sessionMs, extendedMs } = coolingDurations(config);
  const ledger = options.ledger ?? loadExhaustionLedger(home);
  const identities = normalizedIdentityKeys(options);
  const primaryIdentity = identities[0];
  const prev =
    ledger.entries[entryKey(options.label, options.group)] ??
    identities
      .map((id) => ledger.entries[entryKey(id, options.group)])
      .find((item) => item !== undefined);

  let tier: ExhaustionTier = 'session';
  if (prev) {
    const prevExpiry = Date.parse(prev.expiresAt);
    const expired = !Number.isNaN(prevExpiry) && prevExpiry <= nowMs;
    if (expired && !prev.hadSuccessSinceExhaustion) {
      tier = 'extended';
    } else if (!expired) {
      // Still cooling — keep / bump tier if already extended
      tier = prev.tier === 'extended' ? 'extended' : 'session';
    }
  }

  const duration = tier === 'extended' ? extendedMs : sessionMs;
  const providerExpiry = providerResetExpiry(options.resetsAt, nowMs);
  const candidateExpiryMs = providerExpiry ? Date.parse(providerExpiry) : nowMs + duration;
  const candidateSource: 'provider' | 'fixed' = providerExpiry ? 'provider' : 'fixed';
  const resolveUnexpired = (existing: ExhaustionEntry | undefined) => {
    const existingMs = existing ? Date.parse(existing.expiresAt) : Number.NaN;
    const existingSource: 'provider' | 'fixed' = existing?.expirySource ?? 'fixed';
    if (Number.isFinite(existingMs) && existingMs > nowMs) {
      // Confirmed provider resets always replace fixed estimates; between equal authority sources
      // (or when a fixed fallback arrives over an active provider fence), keep the longer expiry.
      if (candidateSource === 'provider' && existingSource === 'fixed') {
        return {
          expiresAt: new Date(candidateExpiryMs).toISOString(),
          expirySource: candidateSource,
        };
      }
      if (
        existingMs > candidateExpiryMs ||
        (existingSource === 'provider' && candidateSource === 'fixed')
      ) {
        return { expiresAt: new Date(existingMs).toISOString(), expirySource: existingSource };
      }
    }
    return {
      expiresAt: new Date(candidateExpiryMs).toISOString(),
      expirySource: candidateSource,
    };
  };
  const labelWindow = resolveUnexpired(prev);
  const entry: ExhaustionEntry = {
    label: options.label,
    provider: options.provider ?? 'codex',
    ...(primaryIdentity ? { accountIdentity: primaryIdentity } : {}),
    ...(options.group ? { group: options.group, pools: [...(options.pools ?? [])] } : {}),
    tier,
    exhaustedAt: new Date(nowMs).toISOString(),
    expiresAt: labelWindow.expiresAt,
    expirySource: labelWindow.expirySource,
    hadSuccessSinceExhaustion: false,
  };
  ledger.entries[entryKey(options.label, options.group)] = entry;
  // Phase 1 records canonical identity fences alongside local labels for fleet-wide visibility;
  // Phase 2 (P1.1) wires `identitiesByLabel` into dispatch/failover selection.
  for (const identity of identities) {
    if (identity === options.label) continue;
    const key = entryKey(identity, options.group);
    const identityWindow = resolveUnexpired(ledger.entries[key]);
    ledger.entries[key] = {
      ...entry,
      label: identity,
      accountIdentity: primaryIdentity,
      expiresAt: identityWindow.expiresAt,
      expirySource: identityWindow.expirySource,
    };
  }
  saveExhaustionLedger(ledger, home);
  return entry;
}

/** Successful run resets tier tracking for that label and any supplied canonical identities. */
export function recordAccountSuccess(options: {
  label: string;
  /** Leaves an entry another provider keeps under the same label. */
  provider?: string;
  accountIdentity?: string | null;
  accountIdentities?: readonly string[];
  home?: string;
  now?: Clock;
  ledger?: ExhaustionLedgerFile;
}): void {
  const home = options.home ?? currentFarmPaths('node').config;
  const ledger = options.ledger ?? loadExhaustionLedger(home);
  const keys = [options.label, ...normalizedIdentityKeys(options)];
  let removed = false;
  for (const key of keys) {
    const entry = ledger.entries[key];
    if (entry && (!options.provider || entry.provider === options.provider)) {
      delete ledger.entries[key];
      removed = true;
    }
  }
  if (!removed) return;
  saveExhaustionLedger(ledger, home);
}

/** Drop every fence recorded for one account, under any label, once its limits were reset. */
export function clearAccountExhaustion(options: {
  provider: string;
  identities: readonly string[];
  home?: string;
}): void {
  const home = options.home ?? currentFarmPaths('node').config;
  // Strict: an unreadable ledger must not be replaced by an empty one.
  const ledger = loadExhaustionLedger(home, { strict: true });
  const fences = Object.entries(ledger.entries).filter(
    ([, entry]) =>
      entry.provider === options.provider &&
      options.identities.includes((entry.accountIdentity ?? entry.label).toLowerCase()),
  );
  if (!fences.length) return;
  for (const [key] of fences) delete ledger.entries[key];
  saveExhaustionLedger(ledger, home);
}

export function filterEligibleLabels(
  labels: string[],
  options: {
    home?: string;
    now?: Clock;
    ledger?: ExhaustionLedgerFile;
    provider?: string;
    identitiesByLabel?: ReadonlyMap<string, readonly string[]>;
  } = {},
): string[] {
  return labels.filter(
    (label) =>
      !isAccountExhausted(label, {
        ...options,
        accountIdentities: options.identitiesByLabel?.get(label),
      }),
  );
}
