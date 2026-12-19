import type { UsageBillingMode } from '@farmslot/protocol';

/**
 * Declarative billing for cost analytics. `providerModes` keys are the provider half of a
 * structured `<provider>/<model>` route this runner reports (e.g. a local inference provider).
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

/**
 * The single declarative billing owner, keyed by registry runner id. Kept outside
 * `RunnerDefinition` so the analytics sink resolves billing without loading the runner registry
 * (and the run store behind it). `null` declares a runner whose usage has no billing account.
 * `usage-billing.test.ts` keeps this table and `KNOWN_RUNNERS` in step.
 */
export const RUNNER_BILLING: Readonly<Record<string, RunnerBillingProfile | null>> = {
  claude: SUBSCRIPTION_BILLING,
  'claude-acp': SUBSCRIPTION_BILLING,
  codex: SUBSCRIPTION_BILLING,
  cursor: SUBSCRIPTION_BILLING,
  grok: SUBSCRIPTION_BILLING,
  antigravity: SUBSCRIPTION_BILLING,
  pi: OPEN_PROVIDER_BILLING,
  opencode: OPEN_PROVIDER_BILLING,
  none: null,
  scripted: null,
};
