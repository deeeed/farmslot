/**
 * The last reason each slot's fleet probes did not run. A refresh logs a reason once, not on
 * every refresh while it lasts; a run in between, or a different reason, logs it again.
 */
const lastReason = new Map<string, string>();

export function slotProbesDidNotRun(slotId: string, error: unknown): void {
  const reason = error instanceof Error ? error.message : String(error);
  if (lastReason.get(slotId) === reason) return;
  lastReason.set(slotId, reason);
  console.warn(`[fleet.refresh] ${slotId}: slot probes did not run`, reason);
}

export function slotProbesRan(slotId: string): void {
  lastReason.delete(slotId);
}
