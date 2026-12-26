// Where PR watches read from: GitHub for merge and CI state, PR monitoring for review signals.
import {
  monitoredPRKey,
  type NormalizedNativeSessionWatchCreate,
  type PRMonitor,
  type PRMonitorConfig,
  type PRMonitorObservation,
  type PRSourceAccount,
  watchesPrSignals,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { github, type ServiceOpts } from '../integrations/github-client.js';
import { defaultGitHubHost } from '../integrations/github-transport.js';
import {
  resolveDefaultPublicationAccount,
  resolvePRSourceAccount,
} from '../pr-monitoring/github-account.js';
import {
  getActivePRMonitoringService,
  type PRMonitoringService,
} from '../pr-monitoring/service.js';
import { samePrincipalOwner } from '../security/work-originator.js';

import { settlePrSnapshot, type WatchPrSnapshot } from './session-watch-triggers.js';
import type { SessionWatchEngine } from './session-watches.js';
import type { WatchRequester } from './session-watches-store.js';

/**
 * Part of a monitor's identity. It keeps a watch's notify-only monitor apart from the project's own
 * enrollment of the same PR, which may repair automatically and must keep its configuration.
 */
const WATCH_MONITOR_TEAM = 'chat-watch';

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

/** Reads made for watches while a run suspends the monitor's own polling, by monitor id. */
const suspendedReads = new Map<string, PRMonitorObservation>();

/**
 * The monitor's observation. A run working on the PR suspends its monitor, so the watch then reads
 * the PR itself at the monitor's cadence, without changing the monitor or starting a repair.
 */
async function currentObservation(
  service: PRMonitoringService,
  monitor: PRMonitor,
): Promise<PRMonitorObservation | undefined> {
  const own = suspendedReads.get(monitor.id);
  const latest = own && own.checkedAt > (monitor.observation?.checkedAt ?? '') ? own : undefined;
  if (own && !latest) suspendedReads.delete(monitor.id);
  const known = latest ?? monitor.observation;
  if (monitor.lifecycle !== 'active' || !service.present(monitor).activeRuns?.length) return known;
  if (known && Date.now() - Date.parse(known.checkedAt) < monitor.config.pollIntervalMs)
    return known;
  const { ownerId, ownerGeneration } = monitor;
  const read = await service.verifyPRReadable(monitor.config, ownerId, ownerGeneration ?? 0);
  suspendedReads.set(monitor.id, read);
  return read;
}

function requesterMonitor(requester: WatchRequester, repo: string, number: number) {
  const service = getActivePRMonitoringService();
  const monitors = service ? requesterMonitors(service, requester, repo, number) : [];
  const monitor = monitors.find(({ lifecycle }) => lifecycle === 'active') ?? monitors[0];
  return service && monitor ? { service, monitor } : undefined;
}

export async function monitoredPrSignals(
  requester: WatchRequester,
  repo: string,
  number: number,
  head?: string,
): Promise<Pick<WatchPrSnapshot, 'signals' | 'signalsAt'>> {
  const found = requesterMonitor(requester, repo, number);
  const observation = found && (await currentObservation(found.service, found.monitor));
  if (!observation) return {};
  // A push may have fixed a conflict seen on the previous head; wait for the next observation.
  const moved = head !== undefined && observation.headSha !== head;
  return {
    signals: observation.signals.filter((signal) => !moved || signal.kind !== 'conflict'),
    signalsAt: observation.checkedAt,
  };
}

function readGitHub(repo: string, number: number, account?: ServiceOpts['account']) {
  return Promise.allSettled([
    github.prView(repo, number, ['state', 'headRefOid'], { account }),
    github.prChecks(repo, number, ['bucket', 'name', 'startedAt', 'completedAt', 'link'], {
      account,
    }),
  ]);
}

/** `requester` is given for signal watches only; other PR watches never touch monitoring. */
export async function readWatchedPr(
  repo: string,
  number: number,
  requester?: WatchRequester,
): Promise<WatchPrSnapshot> {
  let [view, checks] = await readGitHub(repo, number);
  const monitor = requester && requesterMonitor(requester, repo, number)?.monitor;
  if (view.status === 'rejected' && monitor) {
    // The monitor may use an account that can read this PR when the default one cannot.
    const account = await resolvePRSourceAccount(monitor.config.account, monitor.ownerId);
    [view, checks] = await readGitHub(repo, number, account);
  }
  const snapshot = settlePrSnapshot(view, checks);
  if (!requester || snapshot.state !== 'OPEN') return snapshot;
  return { ...snapshot, ...(await monitoredPrSignals(requester, repo, number, snapshot.head)) };
}

/**
 * Makes sure PR monitoring observes the PR for this requester. A new monitor only notifies, and is
 * saved only after the PR was read. A monitor someone paused or stopped is never restarted here, nor
 * is a finished one that would repair the PR automatically.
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
  if (finished?.config.policy.mode === 'notify-only') {
    // The PR may have been reopened; a still closed one finishes again on this check.
    await service.lifecycle(finished.id, principalId, finished.revision, 'active');
    return service.refresh(finished.id, principalId);
  }
  const inactive = finished ?? monitors[0];
  if (inactive)
    throw new GatewayMethodError(
      'PR_MONITOR_INACTIVE',
      `Monitoring of ${repo}#${number} is ${inactive.lifecycle}`,
      { userAction: 'Resume the PR monitor, then create the watch again.' },
    );
  const config: PRMonitorConfig = {
    pr: { host: defaultGitHubHost(), repo, number },
    account: await resolveAccount(principalId, repo),
    teamId: WATCH_MONITOR_TEAM,
    policy: { mode: 'notify-only' },
    pollIntervalMs: 300_000,
    watchedChecks: [],
    automaticAttemptLimit: 2,
    cooldownMs: 300_000,
  };
  await service.verifyPRReadable(config, principalId, generation);
  return service.subscribe(principalId, config, undefined, generation);
}

/**
 * Creates a watch and, for PR signals, its monitoring. The watch comes first, so a refused create
 * never leaves a monitor behind; a new watch whose PR cannot be monitored is removed again.
 */
export async function createMonitoredWatch(
  engine: SessionWatchEngine,
  owner: string,
  input: NormalizedNativeSessionWatchCreate,
  requester: WatchRequester,
  resolveAccount?: ResolveAccount,
): ReturnType<SessionWatchEngine['create']> {
  const result = await engine.create(owner, input, requester);
  const { id, spec, state } = result.watch;
  if (state !== 'active' || spec.kind !== 'pr' || !watchesPrSignals(spec)) return result;
  try {
    await ensureWatchedPrMonitor(requester, spec.repo, spec.number, resolveAccount);
  } catch (error) {
    if (result.created) {
      await engine.cancel(id, () => owner);
      // A kept record would answer a retry with the same idempotency key.
      await engine.store.commit(id, undefined);
    }
    throw error;
  }
  engine.onPrChanged(spec.repo, spec.number);
  return result;
}
