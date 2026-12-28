/**
 * Provider quota windows shared by native per-seat reads, the CodexBar fallback,
 * the gateway exhaustion ledger and fleet UI. Pure data; no credentials.
 */

/** One provider rate-limit window (e.g. Codex 5h primary + weekly secondary). */
export interface ProviderUsageWindow {
  kind: 'primary' | 'secondary';
  /** 0–100 used in this window when known. */
  usedPercent: number | null;
  /** 0–100 remaining; derived from used when the provider reports only used. */
  remainingPercent: number | null;
  /** Exact provider ISO reset time; null when the provider omits it. */
  resetsAt: string | null;
  /** Window length in minutes (300 = 5h, 10080 = 7d) when reported. */
  windowMinutes: number | null;
  /**
   * Quota pool when one account meters model groups separately (Antigravity:
   * "Gemini Models" vs "Claude and GPT models"). Absent for single-pool providers.
   */
  group?: string;
}

/** One banked reset the account may spend. `id` is the provider's opaque handle, not a credential. */
export interface ResetCreditOption {
  id: string;
  title?: string;
  description?: string;
  /** Null when the credit never expires; absent when the provider did not say. */
  expiresAt?: string | null;
}

/** Banked limit resets of one account. Routine samples carry the count alone. */
export interface AccountResetCredits {
  availableCount: number;
  /** Earliest expiry among `options`, when any expires. */
  nextExpiresAt?: string;
  /** Read on demand. The provider may cap the list below `availableCount`. */
  options?: ResetCreditOption[];
}

/** Native per-seat quota sample attached to one profile's account observation. */
export interface NativeSeatQuota {
  windows: ProviderUsageWindow[];
  /**
   * `native-rpc`: runner read API (Codex app-server, `agy usage --json`);
   * `native-event`: session event (Claude).
   */
  source: 'native-rpc' | 'native-event';
  observedAt: string;
  /** Absent when the provider reports no banked resets for this account. */
  resetCredits?: AccountResetCredits;
}

import type { NativeProfileScope } from '../rpc/native-profile.js';

/** Explicit identity of the configured seat a usage row describes. */
export interface ProviderSeatIdentity {
  /** Operator label: native profile id, Codex account label, or `ambient`. */
  profile: string;
  /** True for the seat the host currently launches by default. */
  active: boolean;
  /** Optional usage scope when backed by a scoped native profile. */
  scope?: NativeProfileScope;
  /** Optional failover priority (lower = preferred first). */
  failoverPriority?: number;
}

// Two windows per pool; Antigravity meters two model pools.
const MAX_WINDOWS = 8;

function percent(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(100, value))
    : null;
}

function isoTimestamp(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Providers report epoch seconds; tolerate milliseconds.
    const date = new Date(value < 1e12 ? value * 1000 : value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return typeof value === 'string' && value.length <= 64 && Number.isFinite(Date.parse(value))
    ? new Date(Date.parse(value)).toISOString()
    : null;
}

function groupName(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 64 && !/^\s*$|\p{Cc}/u.test(value)
    ? value.trim()
    : null;
}

function minutes(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/** Normalize one window; null when it carries no quota fact. */
export function providerUsageWindow(
  kind: ProviderUsageWindow['kind'],
  value: unknown,
): ProviderUsageWindow | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const usedPercent = percent(raw.usedPercent);
  const reportedRemaining = percent(raw.remainingPercent);
  const remainingPercent =
    reportedRemaining ?? (usedPercent === null ? null : Math.max(0, 100 - usedPercent));
  const resetsAt = isoTimestamp(raw.resetsAt ?? raw.resetAt);
  if (usedPercent === null && remainingPercent === null && resetsAt === null) return null;
  const group = groupName(raw.group);
  return {
    kind,
    usedPercent,
    remainingPercent,
    resetsAt,
    windowMinutes: minutes(raw.windowMinutes ?? raw.windowDurationMins),
    ...(group ? { group } : {}),
  };
}

/** Bounded projection of a stored or received `windows[]` array. */
export function providerUsageWindows(value: unknown): ProviderUsageWindow[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_WINDOWS).flatMap((entry) => {
    const kind = (entry as { kind?: unknown } | null)?.kind;
    const window =
      kind === 'primary' || kind === 'secondary' ? providerUsageWindow(kind, entry) : null;
    return window ? [window] : [];
  });
}

/**
 * Exact provider reset for an exhausted seat: the latest future `resetsAt` among
 * windows with nothing remaining. Null when no window is exhausted or none reports
 * a reset, so callers fall back to fixed cooling windows.
 */
export function exhaustedWindowResetsAt(
  windows: readonly ProviderUsageWindow[],
  nowMs: number,
): string | null {
  let latest: number | null = null;
  for (const window of windows) {
    if (window.remainingPercent === null || window.remainingPercent > 0 || !window.resetsAt)
      continue;
    const at = Date.parse(window.resetsAt);
    if (at > nowMs && (latest === null || at > latest)) latest = at;
  }
  return latest === null ? null : new Date(latest).toISOString();
}

/** Every reported window is known to have quota left. Unknown percentages prove nothing. */
export function quotaAvailable(windows: readonly ProviderUsageWindow[]): boolean {
  return (
    windows.length > 0 &&
    windows.every(({ remainingPercent }) => remainingPercent !== null && remainingPercent > 0)
  );
}

/** One spent quota pool; `group` is absent for an account with a single pool. */
export interface ExhaustedQuotaPool {
  group?: string;
  resetsAt: string;
}

/** Every named quota pool a sample reports, in report order. */
export function quotaPools(windows: readonly Pick<ProviderUsageWindow, 'group'>[]): string[] {
  return [...new Set(windows.flatMap((window) => (window.group ? [window.group] : [])))];
}

/** The spent pools of a sample with the reset that reopens each: its latest exhausted window. */
export function exhaustedQuotaPools(
  windows: readonly ProviderUsageWindow[],
  nowMs: number,
): ExhaustedQuotaPool[] {
  const groups = new Set(windows.map((window) => window.group));
  return [...groups].flatMap((group) => {
    const resetsAt = exhaustedWindowResetsAt(
      windows.filter((window) => window.group === group),
      nowMs,
    );
    return resetsAt ? [{ ...(group ? { group } : {}), resetsAt }] : [];
  });
}

const MAX_RESET_OPTIONS = 32;

function text(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length <= max && !/^\s*$|\p{Cc}/u.test(value)
    ? value.trim()
    : undefined;
}

/** Whether a value can be the provider's handle of one banked reset. */
export function isResetCreditId(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]{1,256}$/.test(value);
}

function resetCreditOption(value: unknown): ResetCreditOption[] {
  if (!value || typeof value !== 'object') return [];
  const raw = value as Record<string, unknown>;
  if (!isResetCreditId(raw.id)) return [];
  const title = text(raw.title, 128);
  const description = text(raw.description, 512);
  const expiresAt = raw.expiresAt === null ? null : (isoTimestamp(raw.expiresAt) ?? undefined);
  return [
    {
      id: raw.id,
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    },
  ];
}

/** Bounded projection of banked resets; undefined without a usable count. */
export function accountResetCredits(value: unknown): AccountResetCredits | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const count = raw.availableCount;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return undefined;
  const options = Array.isArray(raw.options)
    ? raw.options.slice(0, MAX_RESET_OPTIONS).flatMap(resetCreditOption)
    : undefined;
  const nextExpiresAt =
    options?.flatMap(({ expiresAt }) => (expiresAt ? [expiresAt] : [])).sort()[0] ??
    isoTimestamp(raw.nextExpiresAt);
  return {
    availableCount: count,
    ...(nextExpiresAt ? { nextExpiresAt } : {}),
    ...(options ? { options } : {}),
  };
}

/** Bounded projection of a native seat quota sample; undefined when empty. */
export function nativeSeatQuota(value: unknown): NativeSeatQuota | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const windows = providerUsageWindows(raw.windows);
  const observedAt = isoTimestamp(raw.observedAt);
  const source = raw.source === 'native-rpc' || raw.source === 'native-event' ? raw.source : null;
  if (!windows.length || !observedAt || !source) return undefined;
  const resetCredits = accountResetCredits(raw.resetCredits);
  return { windows, source, observedAt, ...(resetCredits ? { resetCredits } : {}) };
}
