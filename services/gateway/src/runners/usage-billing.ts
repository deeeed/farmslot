import { normalizeRunner, type UsageBillingMode } from '@farmslot/protocol';

import { RUNNER_BILLING } from './registry/billing.js';

/** Provider half of a structured `<provider>/<model>` route, lower-cased; null for bare ids. */
export function modelRouteProvider(model: string | null | undefined): string | null {
  const slash = model?.indexOf('/') ?? -1;
  return model && slash > 0 ? model.slice(0, slash).trim().toLowerCase() || null : null;
}

/** Billing mode for usage a runner reported, from its declarative billing profile only. */
export function resolveUsageBilling(
  runner: string | null | undefined,
  model: string | null | undefined,
): UsageBillingMode {
  if (!runner) return 'unknown';
  const billing = Object.hasOwn(RUNNER_BILLING, normalizeRunner(runner))
    ? RUNNER_BILLING[normalizeRunner(runner)]
    : undefined;
  if (!billing) return 'unknown';
  const provider = modelRouteProvider(model);
  return (provider && billing.providerModes?.[provider]) || billing.mode;
}
