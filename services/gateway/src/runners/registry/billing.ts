import type { UsageBillingMode } from '@farmslot/protocol';

/**
 * Declarative billing for cost analytics. `providerModes` keys are the provider half of a
 * structured `<provider>/<model>` route this runner reports (e.g. a local inference provider).
 * Kept dependency-free so the analytics sink can resolve billing without loading the registry.
 */
export interface RunnerBillingProfile {
  mode: UsageBillingMode;
  providerModes?: Readonly<Record<string, UsageBillingMode>>;
}

export const SUBSCRIPTION_BILLING: RunnerBillingProfile = { mode: 'subscription' };

/** Provider-routed runners bill per token unless the route names a local inference provider. */
export const OPEN_PROVIDER_BILLING: RunnerBillingProfile = {
  mode: 'metered',
  providerModes: { localsparks: 'local', omlx: 'local', ollama: 'local', lmstudio: 'local' },
};

/** Billing by runner id; each `RunnerDefinition.billing` references its entry here. */
export const RUNNER_BILLING: Readonly<Record<string, RunnerBillingProfile>> = {
  claude: SUBSCRIPTION_BILLING,
  'claude-acp': SUBSCRIPTION_BILLING,
  codex: SUBSCRIPTION_BILLING,
  cursor: SUBSCRIPTION_BILLING,
  grok: SUBSCRIPTION_BILLING,
  antigravity: SUBSCRIPTION_BILLING,
  pi: OPEN_PROVIDER_BILLING,
  opencode: OPEN_PROVIDER_BILLING,
};
