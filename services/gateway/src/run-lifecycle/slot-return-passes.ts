/**
 * The orphan reconciler's slower passes over slots nothing is using: a finished run's released
 * checkout, and a hold that keeps no unmerged work. Both throttle themselves per slot.
 */
export async function runSlotReturnPasses(
  absentNode: (slotId: string) => Promise<string | null>,
): Promise<void> {
  const [released, held] = await Promise.all([
    import('./released-checkout-retry.js'),
    import('./held-slot-reclaim.js'),
  ]);
  const results = await Promise.allSettled([
    released
      .defaultReleasedCheckoutRetryDeps(absentNode)
      .then((deps) => released.retryReleasedCheckoutIdleReturns(deps)),
    held.reclaimHeldSlots(absentNode),
  ]);
  const errors: unknown[] = [];
  for (const result of results) if (result.status === 'rejected') errors.push(result.reason);
  if (errors.length) throw new AggregateError(errors, errors.map(String).join('; '));
}
