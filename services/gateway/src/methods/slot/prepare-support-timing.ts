import type { NodeSupportDeliveryProgress } from '../../node-support/ensure.js';

/**
 * Prepare's node support delivery progress, also timing each phase the delivery enters,
 * so a prepare can say where its support-bundle step spent the time.
 */
export function timedDeliveryProgress(now: () => number = Date.now): {
  progress: NodeSupportDeliveryProgress;
  summary: () => string;
} {
  const spent: Array<{ phase: string; ms: number }> = [];
  let current = '';
  let since = now();
  const close = () => {
    if (current) spent.push({ phase: current, ms: now() - since });
  };
  const progress: NodeSupportDeliveryProgress = {
    get phase() {
      return current;
    },
    set phase(next: string) {
      close();
      current = next;
      since = now();
    },
    sentBytes: 0,
    totalBytes: 0,
  };
  const summary = () =>
    [...spent, ...(current ? [{ phase: current, ms: now() - since }] : [])]
      .map(({ phase, ms }) => `${phase} ${(ms / 1000).toFixed(1)}s`)
      .join(', ');
  return { progress, summary };
}
