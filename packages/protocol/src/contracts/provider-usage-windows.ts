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
}

/** Native per-seat quota sample attached to one profile's account observation. */
export interface NativeSeatQuota {
  windows: ProviderUsageWindow[];
  /** `native-rpc`: runner read API (Codex app-server); `native-event`: session event (Claude). */
  source: 'native-rpc' | 'native-event';
  observedAt: string;
}

/** Explicit identity of the configured seat a usage row describes. */
export interface ProviderSeatIdentity {
  /** Operator label: native profile id, Codex account label, or `ambient`. */
  profile: string;
  /** True for the seat the host currently launches by default. */
  active: boolean;
}

const MAX_WINDOWS = 4;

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
  return {
    kind,
    usedPercent,
    remainingPercent,
    resetsAt,
    windowMinutes: minutes(raw.windowMinutes ?? raw.windowDurationMins),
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

/** Bounded projection of a native seat quota sample; undefined when empty. */
export function nativeSeatQuota(value: unknown): NativeSeatQuota | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const windows = providerUsageWindows(raw.windows);
  const observedAt = isoTimestamp(raw.observedAt);
  const source = raw.source === 'native-rpc' || raw.source === 'native-event' ? raw.source : null;
  return windows.length && observedAt && source ? { windows, source, observedAt } : undefined;
}
