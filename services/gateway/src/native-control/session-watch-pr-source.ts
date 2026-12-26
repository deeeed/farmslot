// Where PR watches read from: GitHub for merge and CI state, PR monitoring for review signals.
import {
  monitoredPRKey,
  type PRMonitor,
  type PRMonitorConfig,
  type PRSourceAccount,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { github } from '../integrations/github-client.js';
import { defaultGitHubHost } from '../integrations/github-transport.js';
import { resolveDefaultPublicationAccount } from '../pr-monitoring/github-account.js';
import {
  getActivePRMonitoringService,
  type PRMonitoringService,
} from '../pr-monitoring/service.js';
import { samePrincipalOwner } from '../security/work-originator.js';

import { settlePrSnapshot, type WatchPrSnapshot } from './session-watch-triggers.js';
import type { WatchRequester } from './session-watches-store.js';

type ResolveAccount = (ownerId: string, repo: string) => Promise<PRSourceAccount>;

const defaultAccount: ResolveAccount = async (ownerId, repo) =>
  (await resolveDefaultPublicationAccount(ownerId, repo)).account;

/** The requester's own monitors of this PR; another principal's never feed their watch. */
function requesterMonitors(
  service: PRMonitoringService,
  requester: WatchRequester,
  repo: string,
  number: number,
): PRMonitor[] {
  const key = monitoredPRKey({ host: defaultGitHubHost(), repo, number });
  const owner = { ownerId: requester.principalId, ownerGeneration: requester.generation };
  return service.store.snapshot((data) =>
    data.monitors.filter(
      (monitor) => samePrincipalOwner(monitor, owner) && monitoredPRKey(monitor.config.pr) === key,
    ),
  );
}

/** Signals of the latest observation when several accounts monitor the same PR. */
export function monitoredPrSignals(
  requester: WatchRequester,
  repo: string,
  number: number,
): WatchPrSnapshot['signals'] {
  const service = getActivePRMonitoringService();
  if (!service) return undefined;
  return requesterMonitors(service, requester, repo, number)
    .flatMap(({ observation }) => (observation ? [observation] : []))
    .sort((a, b) => b.checkedAt.localeCompare(a.checkedAt))[0]?.signals;
}

export async function readWatchedPr(
  repo: string,
  number: number,
  requester?: WatchRequester,
): Promise<WatchPrSnapshot> {
  const [view, checks] = await Promise.allSettled([
    github.prView(repo, number, ['state']),
    github.prChecks(repo, number, ['bucket', 'name', 'startedAt', 'completedAt', 'link']),
  ]);
  const signals = requester && monitoredPrSignals(requester, repo, number);
  return { ...settlePrSnapshot(view, checks), ...(signals ? { signals } : {}) };
}

/**
 * Makes sure PR monitoring observes the PR for this requester. A new monitor only notifies, and is
 * saved only after the PR was read. A monitor someone paused or stopped is never restarted here.
 */
export async function ensureWatchedPrMonitor(
  requester: WatchRequester,
  repo: string,
  number: number,
  resolveAccount: ResolveAccount = defaultAccount,
): Promise<PRMonitor> {
  const service = getActivePRMonitoringService();
  if (!service)
    throw new GatewayMethodError('PR_MONITORING_UNAVAILABLE', 'PR monitoring is not running');
  const { principalId, generation } = requester;
  const monitors = requesterMonitors(service, requester, repo, number);
  const active = monitors.find((monitor) => monitor.lifecycle === 'active');
  if (active) return active;
  const finished = monitors.find((monitor) => monitor.lifecycle === 'finished');
  if (finished) {
    // The PR may have been reopened; a still closed one finishes again on this check.
    await service.lifecycle(finished.id, principalId, finished.revision, 'active');
    return service.refresh(finished.id, principalId);
  }
  if (monitors[0])
    throw new GatewayMethodError(
      'PR_MONITOR_INACTIVE',
      `Monitoring of ${repo}#${number} is ${monitors[0].lifecycle}`,
      { userAction: 'Resume the PR monitor, then create the watch again.' },
    );
  const config: PRMonitorConfig = {
    pr: { host: defaultGitHubHost(), repo, number },
    account: await resolveAccount(principalId, repo),
    policy: { mode: 'notify-only' },
    pollIntervalMs: 300_000,
    watchedChecks: [],
    automaticAttemptLimit: 2,
    cooldownMs: 300_000,
  };
  await service.verifyPRReadable(config, principalId, generation);
  return service.subscribe(principalId, config, undefined, generation);
}
