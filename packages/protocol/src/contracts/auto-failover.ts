/**
 * What a run does when its worker's account has no quota left. `ask` waits on the operator's
 * card, `same-runner-only` moves an autonomous native worker to another registered profile of
 * the same runner and scope, and `off` offers no other account or provider.
 */
export const AUTO_FAILOVER_POLICIES = ['ask', 'same-runner-only', 'off'] as const;
export type AutoFailoverPolicy = (typeof AUTO_FAILOVER_POLICIES)[number];

/** Absent stays absent; any other value, null included, must be a known policy. */
export function parseAutoFailover(
  value: unknown,
  label = 'autoFailover',
): AutoFailoverPolicy | undefined {
  if (value === undefined) return undefined;
  const policy = AUTO_FAILOVER_POLICIES.find((known) => known === value);
  if (!policy) throw new Error(`${label} must be one of: ${AUTO_FAILOVER_POLICIES.join(', ')}`);
  return policy;
}
