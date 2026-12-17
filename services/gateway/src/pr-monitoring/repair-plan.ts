import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  assertPRRepairExecutionProfile,
  isPRWorkspaceExecutionProfile,
  type PressureAdmissionDecision,
  type PRExecutionProfile,
  type PRMonitor,
  type PRMonitorIncident,
  type PRMonitorRepair,
  type PRRepairExecutionProfile,
  type PRRepairResourceGuardrails,
  type PRRepairTier,
  resolveRepairTier,
} from '@farmslot/protocol';

import { capturePressureAdmissionDecisionsLightweight } from '../methods/dispatch/pressure-admission.js';

export const DEFAULT_MAX_CONCURRENT_LIGHT_REPAIRS = 1;
export const DEFAULT_MAX_RETAINED_REPAIR_WORKTREES = 2;
export const DEFAULT_MAX_REPAIR_DISK_BUDGET_BYTES = 512 * 1024 * 1024;
export const DEFAULT_REPAIR_IDLE_TTL_MS = 15 * 60_000;

export interface ManualRepairSelection {
  project: string;
  execution: PRRepairExecutionProfile;
  tier?: PRRepairTier;
  escalationReason?: string;
}

export interface PRRepairTierDecision {
  tier: PRRepairTier;
  reason: string;
  requiresFullSlot: boolean;
}

export interface ResolvedPRRepairGuardrails {
  maxConcurrentLightRepairs: number;
  maxRetainedWorktrees: number;
  maxDiskBudgetBytes: number;
  idleTtlMs: number;
  allowTierB: boolean;
  tierBSharedCachePath?: string;
}

export type LightRepairRejectionCode =
  | 'CONCURRENCY_CAP'
  | 'WORKTREE_COUNT_CAP'
  | 'DISK_BUDGET_CAP'
  | 'HOST_PRESSURE'
  | 'TIER_B_DISABLED';

export type LightRepairAdmissionVerdict =
  | { allowed: true; guardrails: ResolvedPRRepairGuardrails }
  | {
      allowed: false;
      code: LightRepairRejectionCode;
      reason: string;
      guardrails: ResolvedPRRepairGuardrails;
    };

export interface LightRepairAdmissionInput {
  machine: string;
  tier: Extract<PRRepairTier, 'tier-a' | 'tier-b'>;
  activeLightRepairs: number;
  retainedWorktreeCount: number;
  retainedDiskBytes: number;
  estimatedAdditionalBytes?: number;
  guardrails?: PRRepairResourceGuardrails;
  pressure?: PressureAdmissionDecision;
}

let testPressureProvider: ((machine: string) => PressureAdmissionDecision | undefined) | undefined;

export function setRepairWorkspacePressureProvider(
  provider: ((machine: string) => PressureAdmissionDecision | undefined) | undefined,
): void {
  testPressureProvider = provider;
}

export function resolvePressureForMachine(
  machine: string,
  override?: PressureAdmissionDecision,
): PressureAdmissionDecision | undefined {
  return (
    override ??
    testPressureProvider?.(machine) ??
    capturePressureAdmissionDecisionsLightweight([machine]).get(machine)
  );
}

const positiveInt = (v: number | undefined, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;

export function resolvePRRepairGuardrails(
  override?: PRRepairResourceGuardrails,
): ResolvedPRRepairGuardrails {
  return {
    maxConcurrentLightRepairs: positiveInt(
      override?.maxConcurrentLightRepairs,
      DEFAULT_MAX_CONCURRENT_LIGHT_REPAIRS,
    ),
    maxRetainedWorktrees: positiveInt(
      override?.maxRetainedWorktrees,
      DEFAULT_MAX_RETAINED_REPAIR_WORKTREES,
    ),
    maxDiskBudgetBytes: positiveInt(
      override?.maxDiskBudgetBytes,
      DEFAULT_MAX_REPAIR_DISK_BUDGET_BYTES,
    ),
    idleTtlMs: positiveInt(override?.idleTtlMs, DEFAULT_REPAIR_IDLE_TTL_MS),
    allowTierB: override?.allowTierB ?? false,
    ...(override?.tierBSharedCachePath
      ? { tierBSharedCachePath: override.tierBSharedCachePath }
      : {}),
  };
}

export function evaluateLightRepairAdmission(
  input: LightRepairAdmissionInput,
): LightRepairAdmissionVerdict {
  const guardrails = resolvePRRepairGuardrails(input.guardrails);
  if (input.tier === 'tier-b' && !guardrails.allowTierB) {
    return {
      allowed: false,
      code: 'TIER_B_DISABLED',
      reason: 'Tier B shared-cache repair is disabled; opt in explicitly for this project',
      guardrails,
    };
  }
  if (input.activeLightRepairs >= guardrails.maxConcurrentLightRepairs) {
    return {
      allowed: false,
      code: 'CONCURRENCY_CAP',
      reason: `Light repair concurrency cap reached on ${input.machine} (${input.activeLightRepairs}/${guardrails.maxConcurrentLightRepairs})`,
      guardrails,
    };
  }
  if (input.retainedWorktreeCount >= guardrails.maxRetainedWorktrees) {
    return {
      allowed: false,
      code: 'WORKTREE_COUNT_CAP',
      reason: `Retained repair worktree cap reached on ${input.machine} (${input.retainedWorktreeCount}/${guardrails.maxRetainedWorktrees})`,
      guardrails,
    };
  }
  const projectedBytes = input.retainedDiskBytes + Math.max(0, input.estimatedAdditionalBytes ?? 0);
  if (projectedBytes > guardrails.maxDiskBudgetBytes) {
    return {
      allowed: false,
      code: 'DISK_BUDGET_CAP',
      reason: `Repair worktree disk budget exceeded on ${input.machine} (${projectedBytes} > ${guardrails.maxDiskBudgetBytes} bytes)`,
      guardrails,
    };
  }
  const pressure = resolvePressureForMachine(input.machine, input.pressure);
  if (!pressure || pressure.outcome === 'rejected') {
    const detail =
      pressure?.outcome === 'rejected'
        ? pressure.reason || 'host memory/CPU pressure too high'
        : 'host pressure telemetry unavailable';
    return {
      allowed: false,
      code: 'HOST_PRESSURE',
      reason: `Host pressure prevents off-slot PR repair on ${input.machine}: ${detail}`,
      guardrails,
    };
  }
  return { allowed: true, guardrails };
}

function matchStructuredCheckRule(
  incidents: readonly PRMonitorIncident[],
  guardrails?: PRRepairResourceGuardrails,
): { checkName: string; tier: PRRepairTier } | undefined {
  const rules = guardrails?.checkTierRules;
  if (!rules?.length) return undefined;
  const rank: Record<PRRepairTier, number> = { 'tier-a': 1, 'tier-b': 2, 'tier-c': 3 };
  let winner: { checkName: string; tier: PRRepairTier } | undefined;
  for (const incident of incidents) {
    const name = incident.signal.checkName?.trim().toLowerCase();
    if (!name) continue;
    const rule = rules.find((entry) => entry.checkName.trim().toLowerCase() === name);
    if (!rule) continue;
    if (!winner || rank[rule.tier] > rank[winner.tier]) {
      winner = { checkName: rule.checkName, tier: rule.tier };
    }
  }
  return winner;
}

export function classifyPRRepairTier(
  incidents: readonly PRMonitorIncident[],
  options: {
    execution?: PRExecutionProfile;
    requestedTier?: PRRepairTier;
    escalate?: boolean;
    escalationReason?: string;
    guardrails?: PRRepairResourceGuardrails;
    defaultTier?: PRRepairTier;
  } = {},
): PRRepairTierDecision {
  if (options.escalate || options.requestedTier === 'tier-c') {
    return {
      tier: 'tier-c',
      reason: options.escalationReason ?? 'Explicit operator escalation to full slot',
      requiresFullSlot: true,
    };
  }
  const allowTierB = options.guardrails?.allowTierB === true;
  const matchedRule = matchStructuredCheckRule(incidents, options.guardrails);
  if (matchedRule) {
    if (matchedRule.tier === 'tier-c') {
      return {
        tier: 'tier-c',
        reason: `Structured check rule routes "${matchedRule.checkName}" to Tier C full-slot execution`,
        requiresFullSlot: true,
      };
    }
    if (matchedRule.tier === 'tier-b') {
      return allowTierB
        ? {
            tier: 'tier-b',
            reason: `Structured check rule routes "${matchedRule.checkName}" to opt-in Tier B`,
            requiresFullSlot: false,
          }
        : {
            tier: 'tier-a',
            reason: `Structured rule requested Tier B for "${matchedRule.checkName}", but Tier B is disabled; falling back to Tier A`,
            requiresFullSlot: false,
          };
    }
    return {
      tier: 'tier-a',
      reason: `Structured check rule routes "${matchedRule.checkName}" to Tier A zero-install`,
      requiresFullSlot: false,
    };
  }
  if (options.requestedTier === 'tier-b') {
    return allowTierB
      ? {
          tier: 'tier-b',
          reason: 'Requested Tier B shared-cache/CoW worktree',
          requiresFullSlot: false,
        }
      : {
          tier: 'tier-a',
          reason: 'Tier B not opted in; falling back to Tier A zero-install',
          requiresFullSlot: false,
        };
  }
  if (options.execution && isPRWorkspaceExecutionProfile(options.execution)) {
    const profileTier = options.execution.repairTier ?? options.defaultTier;
    if (profileTier === 'tier-b' && allowTierB) {
      return {
        tier: 'tier-b',
        reason: 'Workspace profile opted into Tier B',
        requiresFullSlot: false,
      };
    }
    return {
      tier: 'tier-a',
      reason: 'Default Tier A zero-install detached-HEAD worktree',
      requiresFullSlot: false,
    };
  }
  if (options.requestedTier === 'tier-a' || options.defaultTier === 'tier-a') {
    return {
      tier: 'tier-a',
      reason: 'Default Tier A zero-install detached-HEAD worktree',
      requiresFullSlot: false,
    };
  }
  return {
    tier: 'tier-c',
    reason: 'Slot execution profile selected for full-slot repair',
    requiresFullSlot: true,
  };
}

export function monitorRepairIsOpen(repair: PRMonitorRepair): boolean {
  return repair.state !== 'finished' && repair.state !== 'cancelled';
}

export function automaticRepairIncidentReason(
  monitor: PRMonitor,
  incident: PRMonitorIncident,
  now = Date.now(),
): string | undefined {
  if (incident.resolvedAt || incident.handledAt) return 'Incident is already resolved or handled';
  if (incident.resumeCondition) return incident.resumeCondition;
  if (incident.snoozedUntil && Date.parse(incident.snoozedUntil) > now)
    return `Incident is snoozed until ${incident.snoozedUntil}`;
  if (incident.attemptCount >= monitor.config.automaticAttemptLimit)
    return 'Automatic repair attempt limit reached; request repair explicitly';
  if (
    incident.lastAttemptAt &&
    now < Date.parse(incident.lastAttemptAt) + monitor.config.cooldownMs
  )
    return `Repair cooldown ends at ${new Date(Date.parse(incident.lastAttemptAt) + monitor.config.cooldownMs).toISOString()}`;
  return undefined;
}

function collectEligibleRepairIncidents(
  monitor: PRMonitor,
  manual: ManualRepairSelection | undefined,
  now: number,
): PRMonitorIncident[] {
  return monitor.incidents.filter((incident) => {
    if (incident.resolvedAt) return false;
    if (manual) {
      delete incident.handledAt;
      delete incident.resumeCondition;
      delete incident.snoozedUntil;
      delete incident.waitingReason;
      return true;
    }
    const reason = automaticRepairIncidentReason(monitor, incident, now);
    if (reason) {
      incident.waitingReason = reason;
      return false;
    }
    delete incident.waitingReason;
    return true;
  });
}

function buildOrUpdateRepairRequest(
  monitor: PRMonitor,
  eligible: PRMonitorIncident[],
  project: string,
  execution: PRRepairExecutionProfile,
  manual: ManualRepairSelection | undefined,
  now: number,
  guardrails?: PRRepairResourceGuardrails,
): PRMonitorRepair {
  const policy = monitor.config.policy;
  const tierDecision = classifyPRRepairTier(eligible, {
    execution,
    requestedTier: manual?.tier,
    escalate: manual?.tier === 'tier-c',
    escalationReason: manual?.escalationReason,
    guardrails,
    defaultTier: policy.mode === 'automatic-repair' ? policy.defaultTier : undefined,
  });
  if (tierDecision.requiresFullSlot && isPRWorkspaceExecutionProfile(execution) && manual) {
    throw new Error(
      'Tier C repair requires a full-slot execution profile, not a workspace profile',
    );
  }
  const existing = monitor.repairs?.find((repair) => monitorRepairIsOpen(repair));
  const request: PRMonitorRepair = existing ?? {
    id: randomUUID(),
    mode: manual ? 'manual' : 'automatic',
    state: 'pending',
    project,
    execution: structuredClone(execution),
    tier: tierDecision.tier,
    ...(manual?.escalationReason ? { escalationReason: manual.escalationReason } : {}),
    headSha: monitor.observation!.headSha,
    incidentIds: [],
    createdAt: new Date(now).toISOString(),
  };
  if (manual) {
    request.mode = 'manual';
    delete request.nextAdmissionAt;
  }
  if (manual || request.mode === 'automatic') {
    request.project = project;
    request.execution = structuredClone(execution);
    request.tier = tierDecision.tier;
    if (manual?.escalationReason) request.escalationReason = manual.escalationReason;
    else if (tierDecision.tier === 'tier-c' && tierDecision.reason) {
      request.escalationReason = tierDecision.reason;
    }
  }
  if (tierDecision.requiresFullSlot && isPRWorkspaceExecutionProfile(request.execution)) {
    request.state = 'blocked';
    request.waitingReason =
      'Tier C repair requires full-slot placement; escalate from workspace profile to a full slot';
  }
  request.headSha = monitor.observation!.headSha;
  request.incidentIds = eligible.map((incident) => incident.id).sort();
  if (!existing) (monitor.repairs ??= []).push(request);
  return request;
}

/** Mutates only the transaction's private monitor copy. Observation does not consume attempts. */
export function planMonitorRepair(
  monitor: PRMonitor,
  manual?: ManualRepairSelection,
  now = Date.now(),
  guardrails?: PRRepairResourceGuardrails,
): PRMonitorRepair | undefined {
  const running = monitor.repairs?.find((repair) => monitorRepairIsOpen(repair) && repair.runId);
  if (running) return running;
  const pendingManual = monitor.repairs?.find(
    (repair) => monitorRepairIsOpen(repair) && repair.mode === 'manual',
  );
  if (
    monitor.lifecycle !== 'active' ||
    monitor.observationError ||
    monitor.observation?.state !== 'open' ||
    now - Date.parse(monitor.observation.checkedAt) > monitor.config.pollIntervalMs + 60_000
  )
    return undefined;
  if (!manual && pendingManual) {
    pendingManual.incidentIds = pendingManual.incidentIds.filter((id) =>
      monitor.incidents.some((incident) => incident.id === id && !incident.resolvedAt),
    );
    pendingManual.headSha = monitor.observation.headSha;
    return pendingManual;
  }
  const policy = monitor.config.policy;
  if (!manual && policy.mode !== 'automatic-repair') return undefined;
  const project = manual?.project ?? monitor.config.project;
  const execution =
    manual?.execution ?? (policy.mode === 'automatic-repair' ? policy.execution : undefined);
  if (!project || !execution)
    throw new Error('Repair needs a project and explicit slot/workspace/model configuration');
  assertPRRepairExecutionProfile(execution);
  const eligible = collectEligibleRepairIncidents(monitor, manual, now);
  if (!eligible.length) {
    const pending = monitor.repairs?.find(
      (repair) => monitorRepairIsOpen(repair) && !repair.runId && repair.mode === 'automatic',
    );
    if (pending) {
      pending.state = 'blocked';
      pending.waitingReason = 'No incident is currently eligible for automatic repair';
    }
    return undefined;
  }
  return buildOrUpdateRepairRequest(monitor, eligible, project, execution, manual, now, guardrails);
}

function repairPolicyRefusal(monitor: PRMonitor, repair: PRMonitorRepair): string | undefined {
  if (!monitorRepairIsOpen(repair)) return 'Repair request is no longer active';
  if (repair.nextAdmissionAt && Date.parse(repair.nextAdmissionAt) > Date.now())
    return repair.waitingReason ?? `Repair admission retries at ${repair.nextAdmissionAt}`;
  if (monitor.lifecycle !== 'active') return 'Monitoring is paused or stopped';
  if (resolveRepairTier(repair) === 'tier-c' && isPRWorkspaceExecutionProfile(repair.execution))
    return 'Tier C repair requires full-slot placement; escalate from workspace profile to a full slot';
  if (repair.mode === 'automatic' && monitor.config.policy.mode !== 'automatic-repair')
    return 'Automatic repair is disabled';
  if (
    repair.mode === 'automatic' &&
    monitor.config.policy.mode === 'automatic-repair' &&
    (repair.project !== monitor.config.project ||
      !isDeepStrictEqual(repair.execution, monitor.config.policy.execution))
  )
    return 'Repair policy changed; execution needs reconciliation';
  return undefined;
}

export function monitorRepairRefusal(
  monitor: PRMonitor,
  repair: PRMonitorRepair,
): string | undefined {
  const policyError = repairPolicyRefusal(monitor, repair);
  if (policyError) return policyError;
  if (monitor.observationError)
    return `Fresh PR observations required: ${monitor.observationError}`;
  if (monitor.observation?.state !== 'open') return 'PR is not open';
  if (
    Date.now() - Date.parse(monitor.observation.checkedAt) >
    monitor.config.pollIntervalMs + 60_000
  )
    return 'PR observations are stale';
  if (!monitor.observation.repairAccess?.allowed)
    return (
      monitor.observation.repairAccess?.reason ?? 'Branch write authority has not been verified'
    );
  if (repair.headSha !== monitor.observation.headSha)
    return 'PR head changed; repair request needs reconciliation';
  for (const id of repair.incidentIds) {
    const incident = monitor.incidents.find((entry) => entry.id === id);
    if (!incident || incident.resolvedAt || incident.handledAt || incident.resumeCondition)
      return 'Repair incident set changed; reconcile queued instructions';
    if (repair.mode === 'automatic') {
      const reason = automaticRepairIncidentReason(monitor, incident);
      if (reason) return reason;
    }
  }
  if (
    !repair.incidentIds.some((id) =>
      monitor.incidents.some(
        (incident) =>
          incident.id === id &&
          !incident.resolvedAt &&
          !incident.handledAt &&
          !incident.resumeCondition,
      ),
    )
  )
    return 'No requested incident remains actionable';
  return undefined;
}
