import { observeAntigravityAccount } from '@farmslot/agent-runtime/native/antigravity';
import { type NativeAccountObservation, providerUsageWindows } from '@farmslot/protocol';

import { isLocal } from '../core/locality.js';
import { shellExpressionForRemotePath } from '../core/remote-paths.js';
import { getNode } from '../fleet/machine-registry.js';

import { AMBIENT_ACCOUNT_LABEL } from './provider-accounts.js';
import { observeRemoteRunnerAccount } from './remote-runner-account.js';
import type { RunnerActiveSubscription, RunnerStatusProvider } from './status-provider.js';

export function mapAntigravityObservationToSubscription(
  obs: NativeAccountObservation,
): RunnerActiveSubscription {
  if (obs.login === 'authenticated') {
    const windows = providerUsageWindows(obs.quota?.windows);
    const tightest = [...windows]
      .filter((window) => window.remainingPercent !== null)
      .sort((a, b) => (a.remainingPercent ?? 0) - (b.remainingPercent ?? 0))[0];
    return {
      runner: 'antigravity',
      accountLabel: AMBIENT_ACCOUNT_LABEL,
      accountEmail: obs.identity?.email ?? null,
      remainingPercent: tightest?.remainingPercent ?? null,
      usedPercent: tightest?.usedPercent ?? null,
      resetsAt: tightest?.resetsAt ?? null,
      ...(windows.length ? { windows } : {}),
      loginMethod: obs.version ? `agy ${obs.version}` : 'agy',
      source: 'antigravity-auth',
      supportsAccountBinding: false,
      codexBarProviderId: null,
      outcome: {
        identity: 'observed',
        quota: windows.length ? 'observed' : obs.quotaError === 'read-failed' ? 'failed' : 'absent',
      },
    };
  }
  if (!obs.installed || obs.reason === 'not-installed') {
    return {
      runner: 'antigravity',
      accountLabel: null,
      accountEmail: null,
      remainingPercent: null,
      usedPercent: null,
      resetsAt: null,
      loginMethod: null,
      source: 'error',
      supportsAccountBinding: false,
      codexBarProviderId: null,
      error: 'agy not found',
      outcome: { identity: 'absent', quota: 'absent' },
    };
  }
  if (obs.login === 'signed-out') {
    return {
      runner: 'antigravity',
      accountLabel: null,
      accountEmail: null,
      remainingPercent: null,
      usedPercent: null,
      resetsAt: null,
      loginMethod: null,
      source: 'error',
      supportsAccountBinding: false,
      codexBarProviderId: null,
      error: 'not-logged-in',
      outcome: { identity: 'absent', quota: 'absent' },
    };
  }
  return {
    runner: 'antigravity',
    accountLabel: null,
    accountEmail: null,
    remainingPercent: null,
    usedPercent: null,
    resetsAt: null,
    loginMethod: null,
    source: 'error',
    supportsAccountBinding: false,
    codexBarProviderId: null,
    error: obs.reason ?? 'status-unavailable',
    outcome: { identity: 'failed', quota: 'absent' },
  };
}

function antigravityFailedSubscription(error: string): RunnerActiveSubscription {
  return {
    runner: 'antigravity',
    accountLabel: null,
    accountEmail: null,
    remainingPercent: null,
    usedPercent: null,
    resetsAt: null,
    loginMethod: null,
    source: 'error',
    supportsAccountBinding: false,
    codexBarProviderId: null,
    error,
    outcome: { identity: 'failed', quota: 'absent' },
  };
}

export const antigravityStatusProvider: RunnerStatusProvider = {
  runnerId: 'antigravity',
  providerId: 'google',
  accountInspection: (vars) => ({
    command: `${shellExpressionForRemotePath(vars.antigravityPath || 'agy')} models`,
    description: 'Antigravity models available to this host login; requires authentication',
  }),
  supportsAccountBinding: false,
  codexBarProviderId: null,

  async getContextPct() {
    return null;
  },

  async getActiveSubscription(vars) {
    if (isLocal(vars.host, vars.machine)) {
      const obs = await observeAntigravityAccount({
        cwd: '/',
        ...(vars.antigravityPath ? { executable: vars.antigravityPath } : {}),
        env: { ...process.env, ...vars.machineEnv },
        quota: true,
      });
      return mapAntigravityObservationToSubscription(obs);
    }
    const node = getNode(vars.machine);
    if (!node) {
      return antigravityFailedSubscription('node-not-connected');
    }
    const result = await observeRemoteRunnerAccount(
      node,
      'antigravity',
      vars.antigravityPath,
      vars.machineEnv,
      undefined,
      true,
    );
    return result.observation
      ? mapAntigravityObservationToSubscription(result.observation)
      : antigravityFailedSubscription(result.error);
  },
};
