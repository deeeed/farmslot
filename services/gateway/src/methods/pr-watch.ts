import { resolve } from 'node:path';

import {
  assertPRMonitorConfig,
  assertPRRepairExecutionProfile,
  assertPRSlotExecutionProfile,
  Events,
  Methods,
  type MonitoredPRIdentity,
  monitoredPRKey,
  type PRMonitor,
  type PRMonitorConfig,
  type PRMonitorPolicy,
  type PRProjectMonitorPolicy,
  type PRRepairTier,
  type PRSourceAccount,
} from '@farmslot/protocol';

import { initPRQueueAdmission } from '../backlog/pr-admission.js';
import { GatewayMethodError } from '../core/method-error.js';
import { farmslotRoot, loadProjectConfig } from '../fleet/state.js';
import { PRRepairDispatcher } from '../pr-monitoring/dispatch.js';
import { verifyPRSourceAccountChange } from '../pr-monitoring/github-account.js';
import {
  defaultLongTermHandoffDeps,
  defaultReconcileDeps,
  handoffRunToLongTermMonitoring,
  reconcileMonitoredPRWithWorkGraph,
  shouldAutoHandoffToLongTermMonitoring,
} from '../pr-monitoring/long-term-handoff.js';
import { PRPublicationEnrollment } from '../pr-monitoring/publication.js';
import {
  PRMonitoringService,
  registerAutoLongTermHandoffHandler,
  setActivePRMonitoringService,
} from '../pr-monitoring/service.js';
import { PRMonitorStore } from '../pr-monitoring/store.js';
import type { GatewayAuthRuntime } from '../security/auth.js';
import { ownerAdminAuthority } from '../security/authorization.js';
import {
  assertNoClientOwnerFields,
  currentSessionOriginator,
  principalOwnerGeneration,
  runPrincipalOwner,
  runWithPrincipalOwner,
} from '../security/work-originator.js';
import { workGraphGoalGraduatesRun } from '../work-graph/goal-policy.js';

let service: PRMonitoringService | undefined;
let dispatcher: PRRepairDispatcher | undefined;
let enrollment: PRPublicationEnrollment | undefined;
let authRuntime: GatewayAuthRuntime | undefined;
let publishPolicy: ((ownerId: string, policy: PRProjectMonitorPolicy) => void) | undefined;

export function initPRMonitorDispatch(
  auth: GatewayAuthRuntime,
  publish: (ownerId: string, event: string, payload: unknown) => void,
  poll: boolean,
): void {
  if (!service) throw new Error('PR monitoring must be initialized before repair dispatch');
  const monitoring = service;
  dispatcher?.stop();
  dispatcher = new PRRepairDispatcher(
    service.store,
    service,
    ownerAdminAuthority(auth),
    (monitor) =>
      runWithPrincipalOwner(monitor, () =>
        publish(monitor.ownerId, Events.PR_WATCH_UPDATED, { monitor: monitoring.present(monitor) }),
      ),
  );
  initPRQueueAdmission('repair', dispatcher);
  enrollment?.stop();
  enrollment = new PRPublicationEnrollment(service.store, service, ownerAdminAuthority(auth));
  if (poll) dispatcher.start();
  if (poll) enrollment.start();
}

export async function initPRMonitoring(
  auth: GatewayAuthRuntime,
  publish: (ownerId: string, event: string, payload: unknown) => void,
  poll: boolean,
): Promise<PRMonitoringService> {
  publishPolicy = (ownerId, policy) => publish(ownerId, Events.PR_WATCH_POLICY_UPDATED, { policy });
  authRuntime = auth;
  service?.stop();
  const store = await PRMonitorStore.load(resolve(farmslotRoot(), '.pr-monitors.json'));
  const repairWorkspacesRoot = resolve(farmslotRoot(), '.pr-repair-workspaces');
  const monitoring = new PRMonitoringService(
    store,
    ownerAdminAuthority(auth),
    (ownerId, monitor) => {
      runWithPrincipalOwner(monitor, () =>
        publish(ownerId, Events.PR_WATCH_UPDATED, { monitor: monitoring.present(monitor) }),
      );
      if (poll) dispatcher?.wake();
    },
    undefined,
    undefined,
    async (monitor, previousObservation) => {
      await reconcileMonitoredPRWithWorkGraph(
        monitor,
        previousObservation,
        defaultReconcileDeps(monitoring),
      );
    },
    repairWorkspacesRoot,
  );
  service = monitoring;
  setActivePRMonitoringService(monitoring);
  registerAutoLongTermHandoffHandler(maybeAutoHandoffRunToLongTermMonitoring);
  // Deterministic gateway startup orphan sweep for lazy off-slot PR repair worktrees.
  await monitoring.sweepWorkspaces().catch((error: unknown) => {
    console.warn(
      `[pr-monitoring] startup repair-workspace orphan sweep failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  });
  if (poll) service.start();
  return service;
}

function params(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Parameters must be an object');
  const p = value as Record<string, unknown>;
  assertNoClientOwnerFields(p);
  return p;
}

function string(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required`);
  return value;
}

function configuration(value: unknown): PRMonitorConfig {
  assertPRMonitorConfig(value);
  return value;
}

/** Select the feedback PR before copying monitor history. Empty until monitoring is initialised. */
export function monitorsSnapshot(targetKey?: string): PRMonitor[] {
  return service
    ? service.store.snapshot((data) =>
        targetKey
          ? data.monitors.filter((monitor) => monitoredPRKey(monitor.config.pr) === targetKey)
          : data.monitors,
      )
    : [];
}

/** Opt-in ADR-078 auto-handoff from detached CI watch into 0-slot long-term PR monitoring. */
export async function maybeAutoHandoffRunToLongTermMonitoring(
  run: import('@farmslot/protocol').Run,
): Promise<PRMonitor | undefined> {
  if (!service) return undefined;
  const policies = service.store.snapshot().projectPolicies ?? [];
  if (!shouldAutoHandoffToLongTermMonitoring(run, policies, workGraphGoalGraduatesRun(run))) {
    return undefined;
  }
  const runOwner = runPrincipalOwner(run);
  const matchingPolicy = policies.find(
    (policy) =>
      policy.enabled &&
      policy.project === run.project &&
      (!runOwner ||
        (policy.ownerId === runOwner.ownerId &&
          (policy.ownerGeneration ?? 0) === (runOwner.ownerGeneration ?? 0))),
  );
  const owner =
    runOwner ??
    (matchingPolicy
      ? { ownerId: matchingPolicy.ownerId, ownerGeneration: matchingPolicy.ownerGeneration }
      : undefined);
  if (!owner) return undefined;
  const authorized = authRuntime
    ? ownerAdminAuthority(authRuntime)(owner.ownerId, owner.ownerGeneration ?? 0)
    : true;
  if (!authorized) return undefined;
  const activeService = service;
  const result = await runWithPrincipalOwner(owner, () =>
    handoffRunToLongTermMonitoring(
      {
        runId: run.id,
        ownerId: owner.ownerId,
        ownerGeneration: owner.ownerGeneration ?? 0,
        autoTransition: true,
      },
      defaultLongTermHandoffDeps(activeService),
    ),
  );
  return result.monitor;
}

/** PRs with an active monitor across every owner, for the dashboard list. */
export function listActiveMonitoredPRs(): MonitoredPRIdentity[] {
  if (!service) return [];
  return service.store
    .snapshot()
    .monitors.filter((monitor) => monitor.lifecycle === 'active')
    .map((monitor) => monitor.config.pr);
}

async function handlePRWatchHandoff(
  monitoring: PRMonitoringService,
  ownerId: string,
  p: Record<string, unknown>,
) {
  const ownerGeneration = principalOwnerGeneration(ownerId);
  const handoff = await handoffRunToLongTermMonitoring(
    {
      runId: string(p.runId, 'runId'),
      ownerId,
      ownerGeneration,
      ...(p.policy !== undefined ? { policy: p.policy as PRMonitorPolicy } : {}),
      ...(p.account !== undefined ? { account: p.account as PRSourceAccount } : {}),
      ...(typeof p.pollIntervalMs === 'number' ? { pollIntervalMs: p.pollIntervalMs } : {}),
      ...(Array.isArray(p.watchedChecks) ? { watchedChecks: p.watchedChecks as string[] } : {}),
      ...(typeof p.automaticAttemptLimit === 'number'
        ? { automaticAttemptLimit: p.automaticAttemptLimit }
        : {}),
      ...(typeof p.cooldownMs === 'number' ? { cooldownMs: p.cooldownMs } : {}),
      ...(p.autoTransition === true ? { autoTransition: true } : {}),
    },
    defaultLongTermHandoffDeps(monitoring),
  );
  return {
    handled: true as const,
    value: {
      monitor: monitoring.present(handoff.monitor),
      ...(handoff.releasedSlotId ? { releasedSlotId: handoff.releasedSlotId } : {}),
      advancedGraphIds: handoff.advancedGraphIds,
    },
  };
}

async function handlePRWatchPruneWorkspace(
  monitoring: PRMonitoringService,
  id: string,
  ownerId: string,
  p: Record<string, unknown>,
) {
  if (
    p.revision !== undefined &&
    (typeof p.revision !== 'number' || !Number.isSafeInteger(p.revision) || p.revision < 1)
  )
    throw new Error('revision must be a positive integer');
  const machine = typeof p.machine === 'string' && p.machine.trim() ? p.machine.trim() : undefined;
  const workspaceId =
    typeof p.workspaceId === 'string' && p.workspaceId.trim() ? p.workspaceId.trim() : undefined;
  const result = await monitoring.pruneWorkspace(
    id,
    ownerId,
    p.revision as number | undefined,
    machine || workspaceId
      ? { ...(machine ? { machine } : {}), ...(workspaceId ? { workspaceId } : {}) }
      : undefined,
  );
  return {
    handled: true as const,
    value: {
      monitor: monitoring.present(result.monitor),
      pruned: result.pruned,
      reclaimedBytes: result.reclaimedBytes,
    },
  };
}

async function handlePRWatchRepairOrEscalate(
  monitoring: PRMonitoringService,
  method: string,
  id: string,
  ownerId: string,
  revision: number,
  p: Record<string, unknown>,
): Promise<PRMonitor> {
  const current = monitoring.store.get(id, ownerId);
  if (method === Methods.PR_WATCH_ESCALATE) {
    assertPRSlotExecutionProfile(p.execution);
    const monitor = await monitoring.requestRepair(id, ownerId, revision, {
      project: string(p.project ?? current.config.project, 'project'),
      execution: p.execution,
      tier: 'tier-c',
      escalationReason:
        typeof p.reason === 'string' && p.reason.trim()
          ? p.reason.trim()
          : 'Escalated to full slot by operator',
    });
    dispatcher?.wake();
    return monitor;
  }
  const execution =
    p.execution ??
    (current.config.policy.mode === 'automatic-repair'
      ? current.config.policy.execution
      : undefined);
  assertPRRepairExecutionProfile(execution);
  const tier =
    p.tier === 'tier-a' || p.tier === 'tier-b' || p.tier === 'tier-c'
      ? (p.tier as PRRepairTier)
      : undefined;
  const monitor = await monitoring.requestRepair(id, ownerId, revision, {
    project: string(p.project ?? current.config.project, 'project'),
    execution,
    ...(tier ? { tier } : {}),
    ...(typeof p.escalationReason === 'string' && p.escalationReason.trim()
      ? { escalationReason: p.escalationReason.trim() }
      : {}),
  });
  dispatcher?.wake();
  return monitor;
}

async function handlePRWatchProjectPolicySet(
  activeService: PRMonitoringService,
  ownerId: string,
  p: Record<string, unknown>,
) {
  const project = string(p.project, 'project');
  if (typeof p.enabled !== 'boolean') throw new Error('enabled must be explicit');
  if (p.enabled && !(await loadProjectConfig(project))?.ci.repo)
    throw new Error('Project has no configured PR repository');
  if (
    p.revision !== undefined &&
    (typeof p.revision !== 'number' || !Number.isSafeInteger(p.revision) || p.revision < 1)
  )
    throw new Error('revision must be a positive integer');
  const config = params(p.config);
  if (['pr', 'project', 'teamId'].some((key) => key in config))
    throw new Error('Project policy config cannot override publication identity');
  const autoHandoff = config.autoHandoffToLongTermMonitoring;
  if (autoHandoff !== undefined && typeof autoHandoff !== 'boolean')
    throw new Error('autoHandoffToLongTermMonitoring must be a boolean');
  const { autoHandoffToLongTermMonitoring: _auto, ...monitorConfig } = config;
  const account = params(monitorConfig.account);
  const full = {
    ...monitorConfig,
    project,
    pr: { host: account.host, repo: 'validation/validation', number: 1 },
  };
  assertPRMonitorConfig(full);
  const policyConfig: PRProjectMonitorPolicy['config'] = {
    account: full.account,
    policy: full.policy,
    pollIntervalMs: full.pollIntervalMs,
    watchedChecks: full.watchedChecks,
    automaticAttemptLimit: full.automaticAttemptLimit,
    cooldownMs: full.cooldownMs,
    ...(autoHandoff !== undefined ? { autoHandoffToLongTermMonitoring: autoHandoff } : {}),
  };
  const previousAccount = activeService.store
    .projectPolicies(ownerId)
    .find((policy) => policy.project === project)?.config.account;
  await verifyPRSourceAccountChange(policyConfig.account, ownerId, previousAccount);
  const policy = await activeService.store.saveProjectPolicy(
    ownerId,
    project,
    p.enabled,
    policyConfig,
    p.revision as number | undefined,
  );
  publishPolicy?.(ownerId, policy);
  void enrollment?.reconcile();
  return { handled: true, value: { policy } };
}

export async function routePRWatchMethod(
  method: string,
  value: unknown,
): Promise<{ handled: boolean; value?: unknown }> {
  if (
    !new Set<string>([
      Methods.PR_WATCH_LIST,
      Methods.PR_WATCH_GET,
      Methods.PR_WATCH_SUBSCRIBE,
      Methods.PR_WATCH_CONFIGURE,
      Methods.PR_WATCH_LIFECYCLE,
      Methods.PR_WATCH_ACKNOWLEDGE,
      Methods.PR_WATCH_REFRESH,
      Methods.PR_WATCH_REPAIR,
      Methods.PR_WATCH_HANDOFF,
      Methods.PR_WATCH_ESCALATE,
      Methods.PR_WATCH_PRUNE_WORKSPACE,
      Methods.PR_WATCH_PROJECT_POLICY_SET,
    ]).has(method)
  )
    return { handled: false };
  if (!service) throw new Error('PR monitoring service is not initialized');
  const presentMonitor = service.present.bind(service);
  const originator = currentSessionOriginator();
  if (originator.kind !== 'principal')
    throw new Error('An authenticated monitoring principal is required');
  const ownerId = originator.principalId;
  const p = params(value);
  if (method === Methods.PR_WATCH_LIST)
    return {
      handled: true,
      value: {
        monitors: service.store.list(ownerId).map(presentMonitor),
        schedulerError: service.schedulerError ?? dispatcher?.error,
        projectPolicies: service.store.projectPolicies(ownerId),
        publicationErrors: enrollment?.errors(ownerId),
      },
    };
  if (method === Methods.PR_WATCH_SUBSCRIBE) {
    const config = configuration(p.config);
    const existing = service.store
      .list(ownerId)
      .find(
        (monitor) =>
          monitoredPRKey(monitor.config.pr) === monitoredPRKey(config.pr) &&
          monitor.config.account.host.toLowerCase() === config.account.host.toLowerCase() &&
          monitor.config.account.login.toLowerCase() === config.account.login.toLowerCase(),
      );
    await verifyPRSourceAccountChange(config.account, ownerId, existing?.config.account);
    return {
      handled: true,
      value: { monitor: presentMonitor(await service.subscribe(ownerId, config)) },
    };
  }
  if (method === Methods.PR_WATCH_HANDOFF) return handlePRWatchHandoff(service, ownerId, p);
  if (method === Methods.PR_WATCH_PROJECT_POLICY_SET)
    return handlePRWatchProjectPolicySet(service, ownerId, p);
  const id = string(p.id, 'id');
  if (method === Methods.PR_WATCH_GET) {
    try {
      return { handled: true, value: { monitor: presentMonitor(service.store.get(id, ownerId)) } };
    } catch (error) {
      if (error instanceof Error && error.message === 'Monitor not found')
        throw new GatewayMethodError('NOT_FOUND', error.message);
      throw error;
    }
  }
  if (method === Methods.PR_WATCH_REFRESH)
    return {
      handled: true,
      value: { monitor: presentMonitor(await service.refresh(id, ownerId)) },
    };
  if (method === Methods.PR_WATCH_PRUNE_WORKSPACE)
    return handlePRWatchPruneWorkspace(service, id, ownerId, p);
  if (typeof p.revision !== 'number' || !Number.isSafeInteger(p.revision) || p.revision < 1)
    throw new Error('revision must be a positive integer');
  let monitor;
  if (method === Methods.PR_WATCH_ESCALATE || method === Methods.PR_WATCH_REPAIR) {
    monitor = await handlePRWatchRepairOrEscalate(service, method, id, ownerId, p.revision, p);
  } else if (method === Methods.PR_WATCH_CONFIGURE) {
    const config = configuration(p.config);
    await verifyPRSourceAccountChange(
      config.account,
      ownerId,
      service.store.get(id, ownerId).config.account,
    );
    monitor = await service.configure(id, ownerId, p.revision, config);
  } else if (method === Methods.PR_WATCH_ACKNOWLEDGE)
    monitor = await service.acknowledge(
      id,
      ownerId,
      p.revision,
      string(p.incidentId, 'incidentId'),
      p.snoozedUntil === undefined ? undefined : string(p.snoozedUntil, 'snoozedUntil'),
    );
  else {
    if (p.lifecycle !== 'active' && p.lifecycle !== 'paused' && p.lifecycle !== 'stopped')
      throw new Error('Invalid monitor lifecycle');
    monitor = await service.lifecycle(id, ownerId, p.revision, p.lifecycle);
  }
  return { handled: true, value: { monitor: presentMonitor(monitor) } };
}
