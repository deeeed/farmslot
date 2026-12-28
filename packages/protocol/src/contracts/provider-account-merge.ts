/** How seat rows of one account combine: freshest window samples, cooling per pool, login health. */
import type { NativeAccountAuthHealth } from '../rpc/native-profile.js';

import { canonicalAccountIdentity, type ProviderRunnerCoolingEntry } from './provider-accounts.js';
import type { SeatQuotaWindowModel } from './provider-quota-view.js';
import { formatResetCountdown } from './reset-countdown.js';

/** One spent quota pool of an account whose other pools still serve. */
export interface CoolingPool {
  group: string;
  /** Countdown to the refill, or null when unknown. */
  coolingFor: string | null;
}

export interface AccountCooling {
  /** No pool of the account serves. */
  whole: boolean;
  coolingFor: string | null;
  /** Spent pools while at least one other pool serves. */
  pools: CoolingPool[];
}

/**
 * Cooling of the account known by any of `keys`. A pool entry cools only its pool, so the account
 * as a whole cools once every pool it reports has one, until the first of them refills.
 */
export function accountCooling(
  entries: readonly ProviderRunnerCoolingEntry[] | undefined,
  keys: readonly (string | null | undefined)[],
  windows: readonly Pick<SeatQuotaWindowModel, 'group'>[],
  nowMs: number,
): AccountCooling {
  const names = new Set(keys.flatMap((key) => (key ? [key.toLowerCase()] : [])));
  const active = (entries ?? []).filter(
    (entry) =>
      names.has(entry.label.toLowerCase()) &&
      (!entry.expiresAt || Date.parse(entry.expiresAt) > nowMs),
  );
  const account = active.find((entry) => !entry.group);
  if (account)
    return {
      whole: true,
      coolingFor: formatResetCountdown(account.expiresAt, nowMs),
      pools: [],
    };
  const spent = active.flatMap(({ group, expiresAt }) => (group ? [{ group, expiresAt }] : []));
  const groups = new Set(windows.flatMap((window) => (window.group ? [window.group] : [])));
  const cooled = new Set(spent.map(({ group }) => group));
  if (groups.size && [...groups].every((group) => cooled.has(group))) {
    const first = spent.map(({ expiresAt }) => expiresAt).sort()[0];
    return { whole: true, coolingFor: formatResetCountdown(first, nowMs), pools: [] };
  }
  return {
    whole: false,
    coolingFor: null,
    pools: spent.map(({ group, expiresAt }) => ({
      group,
      coolingFor: formatResetCountdown(expiresAt, nowMs),
    })),
  };
}

export function mergeCoolingPools(
  existing: readonly CoolingPool[],
  incoming: readonly CoolingPool[],
): CoolingPool[] {
  const byGroup = new Map(incoming.map((pool) => [pool.group, pool]));
  for (const pool of existing) byGroup.set(pool.group, pool);
  return [...byGroup.values()].sort((a, b) => a.group.localeCompare(b.group));
}

const AUTH_SEVERITY: Record<NativeAccountAuthHealth, number> = {
  expired: 3,
  signed_out: 2,
  expiring_soon: 1,
  ok: 0,
};

export function worseAuthHealth(
  left: NativeAccountAuthHealth | null,
  right: NativeAccountAuthHealth | null,
): NativeAccountAuthHealth | null {
  if (!left) return right;
  if (!right) return left;
  return AUTH_SEVERITY[right] > AUTH_SEVERITY[left] ? right : left;
}

/**
 * Whether `next` replaces `prev` for one pool and window. A sample whose window has since reset
 * says nothing about the current one, so it loses to any unexpired sample; then the newer read
 * wins, whichever percentage it carries. Reads of the same or unknown age keep the higher use.
 */
function fresherWindow(prev: SeatQuotaWindowModel, next: SeatQuotaWindowModel): boolean {
  const live = (window: SeatQuotaWindowModel) => window.used !== null && window.resetIn !== 'now';
  if (live(prev) !== live(next)) return live(next);
  const at = (window: SeatQuotaWindowModel) =>
    window.observedAt ? Date.parse(window.observedAt) : Number.NEGATIVE_INFINITY;
  if (at(prev) !== at(next)) return at(next) > at(prev);
  return (next.used ?? -1) > (prev.used ?? -1);
}

const UNTIMED = new Set(['primary', 'secondary']);

export function mergeWindowList(
  existing: readonly SeatQuotaWindowModel[],
  incoming: readonly SeatQuotaWindowModel[],
): SeatQuotaWindowModel[] {
  const byKey = new Map<string, SeatQuotaWindowModel>();
  for (const window of [...existing, ...incoming]) {
    const key = `${window.group ?? ''}:${window.label}`;
    const prev = byKey.get(key);
    if (!prev || fresherWindow(prev, window)) byKey.set(key, window);
  }
  const merged = [...byKey.values()];
  // Drop untimed legacy fallback windows when timed windows exist in the same pool.
  const timedGroups = new Set(
    merged.filter((w) => !UNTIMED.has(w.label)).map((w) => w.group ?? ''),
  );
  const order = (label: string) => (label === '5h' ? 0 : label === '7d' ? 1 : 2);
  return merged
    .filter((w) => !UNTIMED.has(w.label) || !timedGroups.has(w.group ?? ''))
    .sort((a, b) => order(a.label) - order(b.label) || a.label.localeCompare(b.label));
}

/** The organization identities seen with each email identity. */
export function organizationsByEmail(
  rows: readonly { runner: string; email: string | null; accountIdentity: string | null }[],
): Map<string, Set<string>> {
  const organizations = new Map<string, Set<string>>();
  for (const row of rows) {
    const emailKey = canonicalAccountIdentity(row.runner, { email: row.email });
    const id = row.accountIdentity?.trim().toLowerCase();
    if (!emailKey || !id || id === emailKey) continue;
    organizations.set(emailKey, (organizations.get(emailKey) ?? new Set()).add(id));
  }
  return organizations;
}
