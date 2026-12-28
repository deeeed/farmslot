/** One summary per account across the fleet, whichever machines and seats hold its login. */
import type { NativeAccountAuthHealth } from '../rpc/native-profile.js';

import {
  type CoolingPool,
  mergeCoolingPools,
  mergeWindowList,
  organizationsByEmail,
  worseAuthHealth,
} from './provider-account-merge.js';
import { canonicalAccountIdentity, type ProviderAccountsSnapshot } from './provider-accounts.js';
import {
  type ProviderQuotaRowModel,
  providerQuotaRows,
  type SeatQuotaRowModel,
  type SeatQuotaWindowModel,
} from './provider-quota-view.js';
import type { AccountResetCredits } from './provider-usage-windows.js';
import { formatResetCountdown } from './reset-countdown.js';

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
  /** From the seat whose quota was read last. */
  resetCredits: AccountResetCredits | null;
  authHealth: NativeAccountAuthHealth | null;
  loginExpiresAt: string | null;
  expiresIn: string | null;
  /** The whole account cools; one spent pool of several is in `coolingPools`. */
  cooling: boolean;
  coolingFor: string | null;
  coolingPools: CoolingPool[];
}

function rowRefs(row: Pick<SeatQuotaRowModel, 'accountRef' | 'accountRefAliases'>): string[] {
  return row.accountRef ? [row.accountRef, ...row.accountRefAliases] : [];
}

/** The seats' banked resets as last read; hosts of one account can differ in age. */
function latestResetCredits(seats: readonly ProviderQuotaRowModel[]): AccountResetCredits | null {
  const readAt = ({ windows }: ProviderQuotaRowModel) =>
    Date.parse(windows[0]?.observedAt ?? '') || 0;
  return (
    seats.reduce<ProviderQuotaRowModel | null>(
      (latest, seat) =>
        seat.resetCredits && (!latest || readAt(seat) > readAt(latest)) ? seat : latest,
      null,
    )?.resetCredits ?? null
  );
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
  existing.resetCredits = latestResetCredits(existing.seats);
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
        resetCredits: row.resetCredits,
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
