/** Snapshot rows built from what the runner status providers report. */
import {
  canonicalAccountIdentity,
  type ProviderRunnerAccountStatus,
  type ProviderRunnerUsageMirror,
} from '@farmslot/protocol';

import {
  FLEET_SUBSCRIPTION_RUNNERS,
  type RunnerActiveSubscription,
} from '../runners/status-provider.js';

export function statusFromSubscription(
  sub: RunnerActiveSubscription,
): ProviderRunnerAccountStatus['status'] {
  if (sub.inventory) {
    if (sub.inventory.status === 'unavailable') return 'error';
    if (sub.inventory.status === 'unsupported') return 'unsupported';
    if (!sub.supportsAccountBinding) return sub.inventory.accounts.length ? 'ambient' : 'unknown';
  }
  if (sub.source === 'error' && !sub.accountEmail && !sub.accountLabel) return 'error';
  if (sub.source === 'unsupported' && !sub.accountEmail) return 'unsupported';
  if (sub.supportsAccountBinding) {
    if (sub.accountLabel && sub.accountLabel !== 'ambient' && sub.source !== 'ambient') {
      return 'bound';
    }
    return 'ambient';
  }
  if (sub.accountEmail || sub.usedPercent != null || sub.remainingPercent != null) {
    return 'ambient';
  }
  return 'unsupported';
}

export function usageFromSubscription(
  sub: RunnerActiveSubscription,
): ProviderRunnerUsageMirror | null {
  if (
    !sub.accountEmail &&
    !sub.authHealth &&
    sub.remainingPercent == null &&
    sub.usedPercent == null &&
    !sub.resetsAt &&
    !sub.loginMethod &&
    !sub.error
  ) {
    return null;
  }
  const accountIdentity =
    sub.accountIdentity ?? canonicalAccountIdentity(sub.runner, { email: sub.accountEmail });
  return {
    accountEmail: sub.accountEmail,
    ...(accountIdentity ? { accountIdentity } : {}),
    ...(sub.loginExpiresAt !== undefined ? { loginExpiresAt: sub.loginExpiresAt } : {}),
    ...(sub.authHealth ? { authHealth: sub.authHealth } : {}),
    remainingPercent: sub.remainingPercent,
    usedPercent: sub.usedPercent,
    resetsAt: sub.resetsAt,
    ...(sub.windows?.length ? { windows: sub.windows } : {}),
    loginMethod: sub.loginMethod,
    // Prefer status-provider source (native auth / codexbar / bind).
    source:
      sub.source === 'claude-auth' ||
      sub.source === 'grok-auth' ||
      sub.source === 'codex-auth' ||
      sub.source === 'cursor-auth' ||
      sub.source === 'antigravity-auth' ||
      sub.source === 'codexbar' ||
      sub.source === 'farmslot-bind' ||
      sub.source === 'active-profile' ||
      sub.source === 'ambient'
        ? sub.source
        : sub.codexBarProviderId
          ? 'codexbar'
          : null,
    ...(sub.error ? { error: sub.error } : {}),
  };
}

export function unavailableRunners(
  status: ProviderRunnerAccountStatus['status'],
  error?: string,
): ProviderRunnerAccountStatus[] {
  return FLEET_SUBSCRIPTION_RUNNERS.map((runner) => ({
    runner,
    status,
    inventory: {
      status: 'unavailable',
      scope: 'host-default',
      accounts: [],
      error: 'Execution host unavailable',
    },
    activeLabel: null,
    ...(error ? { error } : { source: null }),
    usage: null,
  }));
}
