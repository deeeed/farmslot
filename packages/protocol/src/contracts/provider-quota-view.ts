/**
 * Pure view model for subscription quota windows, shared by Command Center, Companion
 * and `farmslot quota`: compact reset countdowns, window labels, auth expiry warnings,
 * fleet-deduplicated account status, and one row per seat.
 */
import type { NativeAccountAuthHealth } from '../rpc/native-profile.js';

import {
  accountCooling,
  type CoolingPool,
  mergeCoolingPools,
  mergeWindowList,
  worseAuthHealth,
} from './provider-account-merge.js';
import {
  canonicalAccountIdentity,
  type ProviderAccountsSnapshot,
  type ProviderRunnerAccountStatus,
  type ProviderRunnerUsageMirror,
} from './provider-accounts.js';
import { type ProviderUsageWindow, providerUsageWindow } from './provider-usage-windows.js';
import { duration, formatResetCountdown } from './reset-countdown.js';

export { quotaTone, utilizationTone } from './quota-tone.js';
export { formatResetCountdown };

export interface SeatQuotaWindowModel {
  kind: ProviderUsageWindow['kind'];
  /** Window length ("5h", "7d"), else its kind. */
  label: string;
  /** Quota pool for multi-pool accounts (Antigravity Gemini vs Claude/GPT); null otherwise. */
  group: string | null;
  /** 0–100 remaining, or null when the provider reports no percentage. */
  remaining: number | null;
  /** 0–100 used, or null when the provider reports no percentage. */
  used: number | null;
  /** Live countdown to the provider reset ("3h 12m"), or null when unreported. */
  resetIn: string | null;
  /** Exact provider ISO reset, or null when unreported. */
  resetsAt: string | null;
  /** Window length, or null when unreported. */
  windowMinutes: number | null;
  /** When this window was sampled, or null when unreported. */
  observedAt: string | null;
}

export interface SeatQuotaRowModel {
  profile: string;
  email: string | null;
  accountIdentity: string | null;
  /** Opaque account reference, null from an older gateway. */
  accountRef: string | null;
  accountRefAliases: readonly string[];
  /** Plan or login method the provider reports ("max · claude.ai"). */
  loginMethod: string | null;
  loginExpiresAt: string | null;
  authHealth: NativeAccountAuthHealth | null;
  /** Compact countdown while `authHealth === 'expiring_soon'`, else null. */
  expiresIn: string | null;
  state: 'active' | 'cooling' | 'idle';
  /** Countdown to the cooling expiry while the seat cools. */
  coolingFor: string | null;
  /** Spent pools while other pools of the seat still serve; empty when the whole seat cools. */
  coolingPools: CoolingPool[];
  windows: SeatQuotaWindowModel[];
  /** Age of the quota sample ("3h") once it is older than one refresh; null while current. */
  sampleAge: string | null;
  error: string | null;
}

/** One quota row across the fleet: a seat of one runner on one machine. */
export interface ProviderQuotaRowModel extends SeatQuotaRowModel {
  machine: string;
  runner: string;
}

/** Fleet-deduplicated account status grouped by canonical identity per runner. */
export interface FleetAccountSummary {
  key: string;
  runner: string;
  email: string | null;
  /** Opaque reference for links; null from an older gateway. */
  accountRef: string | null;
  /** Every reference usage of this account may carry. */
  accountRefs: string[];
  loginMethod: string | null;
  machines: string[];
  /** One row per machine and seat holding this login. */
  seats: ProviderQuotaRowModel[];
  windows: SeatQuotaWindowModel[];
  authHealth: NativeAccountAuthHealth | null;
  loginExpiresAt: string | null;
  expiresIn: string | null;
  /** The whole account cools; one spent pool of several is in `coolingPools`. */
  cooling: boolean;
  coolingFor: string | null;
  coolingPools: CoolingPool[];
}

export interface AuthExpiryWarning {
  tone: 'fail' | 'warn';
  label: string;
}

export interface MachineAccountAttention {
  tone: 'fail' | 'warn' | 'ok' | 'muted';
  badge: string | null;
}

/** Window label from its length (5h / 7d), else its kind. */
export function windowLabel(window: Pick<ProviderUsageWindow, 'kind' | 'windowMinutes'>): string {
  const minutes = window.windowMinutes;
  if (!minutes) return window.kind;
  if (minutes < 60) return `${minutes}m`;
  return minutes % 1440 === 0 ? `${minutes / 1440}d` : `${Math.round(minutes / 60)}h`;
}

/** Human warning badge for expiring (<24h), expired, or signed-out logins; null when healthy. */
export function formatAuthExpiryWarning(
  authHealth: NativeAccountAuthHealth | null | undefined,
  loginExpiresAt: string | null | undefined,
  nowMs: number,
): AuthExpiryWarning | null {
  if (authHealth === 'expired') return { tone: 'fail', label: 'auth expired' };
  if (authHealth === 'signed_out') return { tone: 'fail', label: 'signed out' };
  if (authHealth === 'expiring_soon') {
    const countdown = formatResetCountdown(loginExpiresAt, nowMs);
    return {
      tone: 'warn',
      label: countdown && countdown !== 'now' ? `expires in ${countdown}` : 'expiring <24h',
    };
  }
  return null;
}

/** Window label with its quota pool, e.g. "Gemini Models 7d". */
export function quotaWindowTitle(window: Pick<SeatQuotaWindowModel, 'label' | 'group'>): string {
  return window.group ? `${window.group} ${window.label}` : window.label;
}

/** Seats are sampled every 5 minutes; anything older was retained or came from a past session. */
const CURRENT_SAMPLE_MS = 10 * 60_000;

export function quotaSampleAge(
  observedAt: string | null | undefined,
  nowMs: number,
): string | null {
  const age = observedAt ? nowMs - Date.parse(observedAt) : 0;
  return age > CURRENT_SAMPLE_MS ? duration(age) : null;
}

/** Display windows; once a window resets, its retained percentage no longer describes it. */
export function quotaWindowModels(
  windows: readonly ProviderUsageWindow[],
  nowMs: number,
  observedAt?: string | null,
): SeatQuotaWindowModel[] {
  return windows.map((window) => {
    const resetIn = formatResetCountdown(window.resetsAt, nowMs);
    const remaining = resetIn === 'now' ? null : window.remainingPercent;
    const roundedRemaining = remaining === null ? null : Math.round(remaining);
    const used =
      resetIn === 'now'
        ? null
        : window.usedPercent !== null
          ? Math.round(window.usedPercent)
          : roundedRemaining !== null
            ? Math.max(0, 100 - roundedRemaining)
            : null;
    return {
      kind: window.kind,
      label: windowLabel(window),
      group: window.group ?? null,
      remaining: roundedRemaining,
      used,
      resetIn,
      resetsAt: window.resetsAt,
      windowMinutes: window.windowMinutes,
      observedAt: observedAt ?? null,
    };
  });
}

/** True when a seat row already shows the host-level probe's quota. */
function hostQuotaShown(runner: Pick<ProviderRunnerAccountStatus, 'seats' | 'usage'>): boolean {
  const email = runner.usage?.accountEmail;
  return Boolean(
    runner.seats?.some(
      (seat) =>
        seat.windows?.length && (seat.seat?.active || (email && seat.accountEmail === email)),
    ),
  );
}

type QuotaRunner = Pick<ProviderRunnerAccountStatus, 'seats' | 'cooling'> & {
  runner?: string;
  observations?: ProviderRunnerAccountStatus['observations'];
};

/** When a usage row's quota was read: its own stamp, else the runner's last quota read. */
function quotaObservedAt(
  usage: Pick<ProviderRunnerUsageMirror, 'observedAt'> | null | undefined,
  runner: Pick<QuotaRunner, 'observations'>,
): string | undefined {
  const at = runner.observations?.quota.observedAt;
  return usage?.observedAt ?? (at === undefined ? undefined : new Date(at).toISOString());
}

function effectiveAuthHealth(
  mirror: Pick<ProviderRunnerUsageMirror, 'authHealth' | 'loginExpiresAt'> | null | undefined,
  nowMs: number,
): NativeAccountAuthHealth | null {
  if (!mirror) return null;
  if (mirror.authHealth === 'signed_out') return 'signed_out';
  if (mirror.loginExpiresAt) {
    const at = Date.parse(mirror.loginExpiresAt);
    if (Number.isFinite(at)) {
      if (at <= nowMs) return 'expired';
      if (at - nowMs < 24 * 60 * 60_000) return 'expiring_soon';
      return 'ok';
    }
  }
  return mirror.authHealth ?? null;
}

/** One row per configured seat; cooling comes from the host or gateway identity ledger. */
export function seatQuotaRows(runner: QuotaRunner, nowMs: number): SeatQuotaRowModel[] {
  return (runner.seats ?? []).flatMap((seat) => {
    if (!seat.seat) return [];
    const profile = seat.seat.profile;
    const identity =
      seat.accountIdentity ??
      (runner.runner
        ? canonicalAccountIdentity(runner.runner, { email: seat.accountEmail })
        : null);
    const observedAt = quotaObservedAt(seat, runner);
    const windows = quotaWindowModels(seat.windows ?? [], nowMs, observedAt);
    const cooling = accountCooling(runner.cooling, [profile, identity], windows, nowMs);
    const authHealth = effectiveAuthHealth(seat, nowMs);
    return [
      {
        profile,
        email: seat.accountEmail,
        accountIdentity: identity,
        accountRef: seat.accountRef ?? null,
        accountRefAliases: seat.accountRefAliases ?? [],
        loginMethod: seat.loginMethod,
        loginExpiresAt: seat.loginExpiresAt ?? null,
        authHealth,
        expiresIn:
          authHealth === 'expiring_soon' ? formatResetCountdown(seat.loginExpiresAt, nowMs) : null,
        state: cooling.whole ? 'cooling' : seat.seat.active ? 'active' : 'idle',
        coolingFor: cooling.coolingFor,
        coolingPools: cooling.pools,
        windows,
        sampleAge: windows.length ? quotaSampleAge(observedAt, nowMs) : null,
        error: seat.error ?? null,
      },
    ];
  });
}

/** Host-level windows, or the single legacy percentage when the probe reports no windows. */
function hostWindows(usage: ProviderRunnerUsageMirror): ProviderUsageWindow[] {
  if (usage.windows?.length) return usage.windows;
  const single = providerUsageWindow('primary', usage);
  return single ? [single] : [];
}

/**
 * Seat rows for one runner, plus a `host` row when the host-level probe read an account no seat
 * row shows. Without seats, the host login is the only row when it has an account, auth health
 * warning, or quota; runners with none (not installed, unsupported) yield nothing.
 */
export function runnerQuotaRows(
  runner: ProviderRunnerAccountStatus,
  nowMs: number,
): SeatQuotaRowModel[] {
  const seats = seatQuotaRows(runner, nowMs);
  const usage = runner.usage;
  const observedAt = quotaObservedAt(usage, runner);
  const windows = quotaWindowModels(usage ? hostWindows(usage) : [], nowMs, observedAt);
  const hostIdentity =
    usage?.accountIdentity ??
    canonicalAccountIdentity(runner.runner, { email: usage?.accountEmail });
  const cooling = accountCooling(
    runner.cooling,
    [runner.activeLabel ?? 'ambient', hostIdentity],
    windows,
    nowMs,
  );
  const authHealth = effectiveAuthHealth(usage, nowMs);
  const hostRow = (profile: string, state: SeatQuotaRowModel['state']): SeatQuotaRowModel => ({
    profile,
    email: usage?.accountEmail ?? null,
    accountIdentity: hostIdentity,
    accountRef: usage?.accountRef ?? null,
    accountRefAliases: usage?.accountRefAliases ?? [],
    loginMethod: usage?.loginMethod ?? null,
    loginExpiresAt: usage?.loginExpiresAt ?? null,
    authHealth,
    expiresIn:
      authHealth === 'expiring_soon' ? formatResetCountdown(usage?.loginExpiresAt, nowMs) : null,
    state: cooling.whole ? 'cooling' : state,
    coolingFor: cooling.coolingFor,
    coolingPools: cooling.pools,
    windows,
    sampleAge: windows.length ? quotaSampleAge(observedAt, nowMs) : null,
    error: usage?.error ?? runner.error ?? null,
  });
  if (seats.length)
    return windows.length && !hostQuotaShown(runner) ? [...seats, hostRow('host', 'idle')] : seats;
  const hasAccount = runner.status === 'bound' || runner.status === 'ambient';
  const hasAuthAlert = authHealth !== null && authHealth !== 'ok';
  if (!windows.length && !hasAccount && !hasAuthAlert) return [];
  return [hostRow(runner.activeLabel ?? 'ambient', 'active')];
}

/** Every machine × runner × seat with quota or an account, machine then runner order. */
export function providerQuotaRows(
  snapshot: Pick<ProviderAccountsSnapshot, 'machines'>,
  nowMs: number,
): ProviderQuotaRowModel[] {
  return [...snapshot.machines]
    .sort((a, b) => a.machine.localeCompare(b.machine))
    .flatMap((machine) =>
      machine.runners.flatMap((runner) =>
        runnerQuotaRows(runner, nowMs).map((row) => ({
          machine: machine.machine,
          runner: runner.runner,
          ...row,
        })),
      ),
    );
}

/** The organization identities seen with each email identity. */
function organizationsByEmail(rows: readonly ProviderQuotaRowModel[]): Map<string, Set<string>> {
  const organizations = new Map<string, Set<string>>();
  for (const row of rows) {
    const emailKey = canonicalAccountIdentity(row.runner, { email: row.email });
    const id = row.accountIdentity?.trim().toLowerCase();
    if (!emailKey || !id || id === emailKey) continue;
    organizations.set(emailKey, (organizations.get(emailKey) ?? new Set()).add(id));
  }
  return organizations;
}

function rowRefs(row: Pick<SeatQuotaRowModel, 'accountRef' | 'accountRefAliases'>): string[] {
  return row.accountRef ? [row.accountRef, ...row.accountRefAliases] : [];
}

/** Add another machine's or seat's view of the same account. */
function mergeFleetSeat(
  existing: FleetAccountSummary,
  row: ProviderQuotaRowModel,
  canonical: string,
  nowMs: number,
): void {
  if (!existing.machines.includes(row.machine)) existing.machines.push(row.machine);
  existing.seats.push(row);
  if (!existing.email && row.email) existing.email = row.email;
  existing.accountRefs = [...new Set([...existing.accountRefs, ...rowRefs(row)])];
  // The reference of the identity the group is keyed by outlives an email-only host's.
  if (row.accountRef && row.accountIdentity?.trim().toLowerCase() === canonical)
    existing.accountRef = row.accountRef;
  existing.accountRef ??= row.accountRef;
  existing.loginMethod ??= row.loginMethod;
  existing.windows = mergeWindowList(existing.windows, row.windows);
  existing.authHealth = worseAuthHealth(existing.authHealth, row.authHealth);
  if (
    row.loginExpiresAt &&
    (!existing.loginExpiresAt ||
      Date.parse(row.loginExpiresAt) < Date.parse(existing.loginExpiresAt))
  ) {
    existing.loginExpiresAt = row.loginExpiresAt;
    existing.expiresIn =
      existing.authHealth === 'expiring_soon'
        ? formatResetCountdown(existing.loginExpiresAt, nowMs)
        : null;
  }
  if (row.state === 'cooling') {
    existing.cooling = true;
    existing.coolingFor ??= row.coolingFor;
  }
  existing.coolingPools = mergeCoolingPools(existing.coolingPools, row.coolingPools);
}

/**
 * Deduplicate accounts across fleet machines by canonical identity (`claude:<orgId|email>`).
 * Reconciles email aliases onto org-keyed identities before grouping so an orgId-reported node
 * and an email-only node sharing one subscription collapse into a single summary row.
 */
export function fleetDeduplicatedAccounts(
  snapshot: Pick<ProviderAccountsSnapshot, 'machines'>,
  nowMs: number,
): FleetAccountSummary[] {
  const observed = providerQuotaRows(snapshot, nowMs);
  const emailToOrgKeys = organizationsByEmail(observed);
  // Usage recorded under an email that several organizations share belongs to none of them.
  const rows = observed.map((row) => {
    const emailKey = canonicalAccountIdentity(row.runner, { email: row.email });
    const shared = emailKey && (emailToOrgKeys.get(emailKey)?.size ?? 0) > 1;
    return shared ? { ...row, accountRefAliases: [] } : row;
  });
  const grouped = new Map<string, FleetAccountSummary>();
  for (const row of rows) {
    const emailKey = canonicalAccountIdentity(row.runner, { email: row.email });
    const rawKey =
      row.accountIdentity?.trim().toLowerCase() ??
      emailKey ??
      `${row.runner}:${row.machine}:${row.profile}`;
    // Always preserve explicit org IDs; only promote email-keyed rows (with or without email field)
    // when one org matches unambiguously.
    const lookupKey = emailKey && rawKey === emailKey ? emailKey : !emailKey ? rawKey : undefined;
    const matchingOrgs = lookupKey ? emailToOrgKeys.get(lookupKey) : undefined;
    const unambiguousOrg = matchingOrgs?.size === 1 ? [...matchingOrgs][0] : undefined;
    const canonical = unambiguousOrg ?? rawKey;
    const existing = grouped.get(canonical);
    if (!existing) {
      grouped.set(canonical, {
        key: canonical,
        runner: row.runner,
        email: row.email,
        accountRef: row.accountRef,
        accountRefs: rowRefs(row),
        loginMethod: row.loginMethod,
        machines: [row.machine],
        seats: [row],
        windows: mergeWindowList([], row.windows),
        authHealth: row.authHealth,
        loginExpiresAt: row.loginExpiresAt,
        expiresIn: row.expiresIn,
        cooling: row.state === 'cooling',
        coolingFor: row.coolingFor,
        coolingPools: row.coolingPools,
      });
      continue;
    }
    mergeFleetSeat(existing, row, canonical, nowMs);
  }
  const rank = (entry: FleetAccountSummary) => {
    if (entry.authHealth === 'expired' || entry.authHealth === 'signed_out') return 0;
    if (
      entry.cooling ||
      entry.coolingPools.length ||
      entry.windows.some((w) => w.used !== null && w.used >= 100)
    )
      return 1;
    if (entry.authHealth === 'expiring_soon') return 2;
    if (entry.windows.some((w) => w.used !== null && w.used >= 80)) return 3;
    return 4;
  };
  return [...grouped.values()]
    .map((entry) => ({ ...entry, machines: [...entry.machines].sort() }))
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        a.runner.localeCompare(b.runner) ||
        (a.email ?? a.key).localeCompare(b.email ?? b.key),
    );
}

/** Compact attention state for a machine's Fleet header Setup button. */
export function machineAccountAttention(
  runners: readonly ProviderRunnerAccountStatus[],
  nowMs: number,
): MachineAccountAttention {
  if (!runners.length) return { tone: 'muted', badge: null };
  const rows = runners.flatMap((runner) => runnerQuotaRows(runner, nowMs));
  if (rows.some((row) => row.authHealth === 'expired'))
    return { tone: 'fail', badge: 'auth expired' };
  if (rows.some((row) => row.authHealth === 'signed_out'))
    return { tone: 'fail', badge: 'signed out' };
  const exhausted = rows
    .flatMap((row) => row.windows)
    .find((window) => window.used !== null && window.used >= 100);
  if (exhausted) return { tone: 'fail', badge: `${exhausted.label} 100%` };
  if (rows.some((row) => row.authHealth === 'expiring_soon'))
    return { tone: 'warn', badge: 'exp <24h' };
  if (runners.some((r) => r.cooling?.length) || rows.some((row) => row.state === 'cooling'))
    return { tone: 'warn', badge: 'cool' };
  const high = rows
    .flatMap((row) => row.windows)
    .filter((window) => window.used !== null && window.used >= 80)
    .sort((a, b) => (b.used ?? 0) - (a.used ?? 0))[0];
  if (high) return { tone: 'warn', badge: `${high.label} ${high.used}%` };
  if (runners.some((r) => r.usage?.accountEmail || r.status === 'bound'))
    return { tone: 'ok', badge: null };
  return { tone: 'muted', badge: null };
}

/** The window with the least left: the limit an operator hits first. */
export function tightestQuotaWindow(
  windows: readonly SeatQuotaWindowModel[],
): SeatQuotaWindowModel | null {
  let tightest: SeatQuotaWindowModel | null = null;
  for (const window of windows) {
    if (window.remaining !== null && window.remaining < (tightest?.remaining ?? Infinity))
      tightest = window;
  }
  return tightest;
}
