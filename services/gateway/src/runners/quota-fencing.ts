import { exhaustedQuotaPools, type ProviderUsageWindow, quotaPools } from '@farmslot/protocol';

import { markAccountExhausted } from './usage-exhaustion-ledger.js';

/** Fence each spent pool until its own reset, so the account keeps serving its other pools. */
export function fenceSpentPools(options: {
  runner: string;
  label: string;
  identities: readonly string[];
  windows: readonly ProviderUsageWindow[];
  nowMs: number;
  home?: string;
}): void {
  const { runner, label, identities, windows, nowMs, home } = options;
  const pools = quotaPools(windows);
  for (const { group, resetsAt } of exhaustedQuotaPools(windows, nowMs))
    markAccountExhausted({
      label: identities[0] ?? label,
      provider: runner,
      accountIdentities: identities,
      ...(group ? { group, pools } : {}),
      resetsAt,
      ...(home ? { home } : {}),
      now: () => nowMs,
    });
}
