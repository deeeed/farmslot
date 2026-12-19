import {
  type ProviderAccountsSnapshot,
  type ProviderQuotaRowModel,
  providerQuotaRows,
} from '@farmslot/protocol';

export interface SubscriptionQuotaView {
  rows: ProviderQuotaRowModel[];
  /** Names unreachable hosts, whose rows are last known or missing. */
  footer: string;
}

export function subscriptionQuotaView(
  snapshot: Pick<ProviderAccountsSnapshot, 'machines'>,
  nowMs: number,
): SubscriptionQuotaView {
  const unreachable = snapshot.machines
    .filter((machine) => machine.reachable === false)
    .map((machine) => machine.machine)
    .sort();
  return {
    rows: providerQuotaRows(snapshot, nowMs),
    footer: unreachable.length
      ? `Unreachable: ${unreachable.join(', ')}. Their rows are last known.`
      : 'Same data as `farmslot quota`.',
  };
}
