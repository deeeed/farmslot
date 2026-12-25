import type { Run } from '@farmslot/protocol';

import type { loadSlotVars } from '../../core/config.js';
import { shellQuote } from '../../core/tmux.js';
import {
  inferSeatPrivacyTier,
  resolveEffectiveRunPrivacyTier,
} from '../../run-engine/dispatch-account-binding.js';
import {
  type AccountBindSpec,
  getRunnerStatusProvider,
  type ResolvedProviderAccount,
  resolveRunnerAccountForDispatch,
} from '../../runners/status-provider.js';

export async function resolveDispatchAccountBind(options: {
  vars: Awaited<ReturnType<typeof loadSlotVars>>;
  runner: string;
  slotId: string;
  forcedLabel: string | null;
  run: Pick<Run, 'privacyTier' | 'project' | 'nativeProfile' | 'metrics'> | null | undefined;
  rawProjectPrivacyTier: unknown;
}): Promise<{ account: ResolvedProviderAccount; bind: AccountBindSpec } | null> {
  const provider = getRunnerStatusProvider(options.runner);
  if (!provider?.supportsAccountBinding) return null;
  const explicitTier = resolveEffectiveRunPrivacyTier(options.run, options.rawProjectPrivacyTier);
  const privacyTier = await inferSeatPrivacyTier({
    explicitTier,
    vars: options.vars,
    runnerId: options.runner,
    preferredLabel:
      options.forcedLabel ??
      options.run?.nativeProfile?.profileId ??
      options.run?.metrics?.providerAccountLabel,
  });
  const accountBind = await resolveRunnerAccountForDispatch({
    vars: options.vars,
    runnerId: options.runner,
    slotId: options.slotId,
    forcedLabel: options.forcedLabel,
    privacyTier,
  });
  if (accountBind) {
    console.log(
      `[dispatch] provider account slot=${options.slotId} machine=${options.vars.machine} runner=${options.runner} label=${accountBind.bind.accountLabel}`,
    );
  }
  return accountBind;
}

/** Bind a non-ambient Claude profile directory in the launched worker shell environment. */
export function applyRunnerAccountBindToLaunch(
  runner: string,
  agentLaunch: string,
  accountBind: { account: ResolvedProviderAccount; bind: AccountBindSpec } | null,
): string {
  if (
    runner !== 'claude' ||
    !accountBind ||
    accountBind.account.ambient ||
    !accountBind.bind.authPath
  ) {
    return agentLaunch;
  }
  const dir = shellQuote(accountBind.bind.authPath);
  return `unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN; export CLAUDE_CONFIG_DIR=${dir} CLAUDE_SECURESTORAGE_CONFIG_DIR=${dir}; ${agentLaunch}`;
}
