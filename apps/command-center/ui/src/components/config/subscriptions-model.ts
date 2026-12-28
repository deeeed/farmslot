import {
  addUsageTotals,
  type AnalyticsCostResult,
  type AnalyticsUsageTotals,
  emptyUsageTotals,
  type FleetAccountSummary,
  fleetDeduplicatedAccounts,
  hasAccountEvidence,
  type ProviderAccountsSnapshot,
  providerCapacity,
  providerCapacityLabel,
  type SeatQuotaWindowModel,
} from '@farmslot/protocol';

export interface SubscriptionProviderGroup {
  provider: string;
  /** "Two of three Claude accounts available, next refill in 40m". */
  capacity: string;
  accounts: FleetAccountSummary[];
}

export interface SubscriptionsView {
  /** Providers whose accounts need action first. */
  groups: SubscriptionProviderGroup[];
  providers: string[];
  machines: string[];
}

export function subscriptionsView(
  snapshot: Pick<ProviderAccountsSnapshot, 'machines'>,
  filter: { provider: string; machine: string },
  nowMs: number,
): SubscriptionsView {
  const accounts = fleetDeduplicatedAccounts(snapshot, nowMs).filter(hasAccountEvidence);
  // Capacity describes the provider's whole fleet pool, whatever machine is being looked at.
  const byProvider = new Map<string, FleetAccountSummary[]>();
  for (const account of accounts)
    byProvider.set(account.runner, [...(byProvider.get(account.runner) ?? []), account]);
  const groups = [...byProvider].flatMap(([provider, pool]) => {
    if (filter.provider && provider !== filter.provider) return [];
    const shown = filter.machine
      ? pool.filter(({ machines }) => machines.includes(filter.machine))
      : pool;
    if (!shown.length) return [];
    const capacity = providerCapacityLabel(provider, providerCapacity(pool), nowMs);
    return [{ provider, capacity, accounts: shown }];
  });
  return {
    groups,
    providers: [...byProvider.keys()].sort(),
    machines: [...new Set(accounts.flatMap(({ machines }) => machines))].sort(),
  };
}

/** Usage recorded for an account under any of its references; undefined when there is none. */
export function accountUsageTotals(
  cost: Pick<AnalyticsCostResult, 'byAccount'>,
  refs: readonly string[],
): AnalyticsUsageTotals | undefined {
  const rows = (cost.byAccount ?? []).filter(
    ({ accountRef }) => accountRef && refs.includes(accountRef),
  );
  return rows.length ? rows.reduce(addUsageTotals, emptyUsageTotals()) : undefined;
}

/** Subscription usage no listed account can claim, or undefined when all of it is attributed. */
export function unattributedUsage(
  cost: Pick<AnalyticsCostResult, 'byAccount'>,
): AnalyticsUsageTotals | undefined {
  return cost.byAccount?.find(({ accountRef }) => accountRef === null);
}

/** Windows by quota pool; accounts without pools have a single unnamed one. */
export function windowsByPool(
  windows: readonly SeatQuotaWindowModel[],
): [string | null, SeatQuotaWindowModel[]][] {
  const pools = new Map<string | null, SeatQuotaWindowModel[]>();
  for (const window of windows)
    pools.set(window.group, [...(pools.get(window.group) ?? []), window]);
  return [...pools];
}

/** When the oldest of the shown windows was read. */
export function oldestSample(windows: readonly SeatQuotaWindowModel[]): string | null {
  const samples = windows.flatMap(({ observedAt }) => (observedAt ? [observedAt] : []));
  return samples.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
}
