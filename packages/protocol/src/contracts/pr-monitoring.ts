import type { NativeProfileReference } from '../rpc/native-profile.js';

import type { WorkerTransport } from './agents.js';
import type { BacklogLaunchSlotPolicy } from './backlog.js';
import type { ReviewSelection } from './runs.js';

export interface MonitoredPRIdentity {
  host: string;
  repo: string;
  number: number;
}

/** Refers to a host/account in the gateway's GitHub CLI credential store. Never a token. */
export interface PRSourceAccount {
  host: string;
  login: string;
}

export interface PRExecutionModel extends ReviewSelection {
  /** Further restrict this model to slots within the profile's slot policy. */
  allowedSlots?: string[];
  /** Further restrict this model to machines within the profile's workspace policy. */
  allowedMachines?: string[];
}

export interface PRSlotExecutionChoice {
  slotId: string;
  machine?: never;
  runner: string;
  model: string | null;
  effort: string | null;
  mode: import('./runs.js').ReviewMode;
  transport?: never;
  nativeProfile?: never;
}

export interface PRWorkspaceExecutionChoice {
  machine: string;
  slotId?: never;
  runner: string;
  model: string | null;
  effort: string | null;
  mode: import('./runs.js').ReviewMode;
  transport?: WorkerTransport;
  nativeProfile?: NativeProfileReference;
}

export type PRExecutionChoice = PRSlotExecutionChoice | PRWorkspaceExecutionChoice;

/** Gateway-owned linkage; public run/queue mutation requests cannot supply it. */
export interface PRWorkReference {
  /** Publication selection frozen by PR admission, never supplied by a public mutation. */
  publication?: import('./review-publication.js').ReviewPublicationPolicy;
  kind: 'review' | 'repair';
  id: string;
  sourceId: string;
  pr: MonitoredPRIdentity;
  headSha: string;
  /** Frozen repair inputs matching the queued worker instructions. */
  incidentIds?: string[];
  /** Frozen automated review policy and authority for repeat-review session selection. */
  review?: {
    profile: string;
    ownerId: string;
    ownerGeneration?: number;
    options: import('./pr-rules.js').PRReviewOptions;
  };
  /** People whose accepted requests this review serves. */
  requestedBy?: import('./member.js').PRReviewRequester[];
  /** Their notes for the reviewer, as far as the owner included them. */
  requesterNote?: string;
}

export type PRRepairTier = 'tier-a' | 'tier-b' | 'tier-c';

export interface PRRepairCheckRule {
  /** Exact CI check name matched structurally against incident.signal.checkName. */
  checkName: string;
  tier: PRRepairTier;
}

export interface PRRepairResourceGuardrails {
  /** Maximum concurrent off-slot (Tier A/B) light repairs per node. Defaults to 1. */
  maxConcurrentLightRepairs?: number;
  /** Maximum retained lightweight repair worktrees per node. Defaults to 2. */
  maxRetainedWorktrees?: number;
  /** Maximum combined disk budget (bytes) for lightweight repair worktrees. Defaults to 512 MiB. */
  maxDiskBudgetBytes?: number;
  /** Idle TTL (ms) after a green repair before pruning the lazy worktree. Defaults to 15 min. */
  idleTtlMs?: number;
  /** Per-project opt-in enabling Tier B shared-cache / CoW worktrees. Defaults to false. */
  allowTierB?: boolean;
  /** Optional shared package cache or CoW dependency source path for Tier B opt-in. */
  tierBSharedCachePath?: string;
  /** Optional explicit structured check-name to tier routing rules configured per project. */
  checkTierRules?: PRRepairCheckRule[];
}

export interface PRRepairWorkspaceSnapshot {
  workspaceId: string;
  machine: string;
  tier: Extract<PRRepairTier, 'tier-a' | 'tier-b'>;
  checkoutPath: string;
  headSha: string;
  headBranch: string;
  state: 'active' | 'idle' | 'pruning' | 'pruned';
  diskBytes: number;
  createdAt: string;
  lastUsedAt: string;
  idleExpiresAt?: string;
  prunedAt?: string;
}

export interface PRLongTermMonitoringState {
  handedOffAt: string;
  sourceRunId?: string;
  releasedSlotId?: string;
  autoTransition?: boolean;
}

export interface PRSlotExecutionProfile {
  slotPolicy: Extract<BacklogLaunchSlotPolicy, { kind: 'exact' | 'pool' }>;
  workspacePolicy?: never;
  /** Ordered alternatives. One review selects one allowed combination. */
  models: PRExecutionModel[];
  transport?: never;
  nativeProfile?: never;
  repairTier?: never;
}

export interface PRWorkspaceExecutionProfile {
  workspacePolicy:
    | { kind: 'exact'; machine: string }
    | { kind: 'pool'; allowedMachines?: string[] };
  slotPolicy?: never;
  /** Ordered alternatives for static review or off-slot repair without a device slot. */
  models: PRExecutionModel[];
  /** Omitted: the operator's `config.sessionTransport` default, tmux for runners without native task reuse. */
  transport?: WorkerTransport;
  nativeProfile?: NativeProfileReference;
  /** Optional off-slot PR repair tier (defaults to tier-a zero-install). */
  repairTier?: Extract<PRRepairTier, 'tier-a' | 'tier-b'>;
}

export type PRRepairWorkspaceExecutionProfile = PRWorkspaceExecutionProfile & {
  repairTier: Extract<PRRepairTier, 'tier-a' | 'tier-b'>;
};

export type PRRepairExecutionProfile = PRSlotExecutionProfile | PRRepairWorkspaceExecutionProfile;

export type PRExecutionProfile = PRSlotExecutionProfile | PRWorkspaceExecutionProfile;

export type PRMonitorPolicy =
  | { mode: 'notify-only' }
  | {
      mode: 'automatic-repair';
      execution: PRRepairExecutionProfile;
      defaultTier?: PRRepairTier;
    };

export interface PRMonitorConfig {
  pr: MonitoredPRIdentity;
  account: PRSourceAccount;
  project?: string;
  teamId?: string;
  policy: PRMonitorPolicy;
  pollIntervalMs: number;
  watchedChecks: string[];
  automaticAttemptLimit: number;
  cooldownMs: number;
}

export type PRMonitorLifecycle = 'active' | 'paused' | 'stopped' | 'finished';

export interface PRMonitorObservation {
  checkedAt: string;
  headSha: string;
  title: string;
  author: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  mergeability: 'mergeable' | 'conflicting' | 'unknown';
  reviewDecision: 'approved' | 'changes-requested' | 'review-required' | 'unknown';
  signals: PRMonitorSignal[];
  /** All observed checks, including unwatched checks and checks still pending. */
  checks?: PRMonitorCheck[];
  repairAccess?: {
    allowed: boolean;
    reason?: string;
    headRepository?: string;
    headBranch?: string;
  };
}

export interface PRMonitorCheck {
  key: string;
  name: string;
  status: 'passed' | 'failed' | 'pending' | 'cancelled' | 'skipped' | 'unknown';
  url: string;
}

/** A provider-owned revision; a new PR head alone never revises a human review. */
export interface PRMonitorSignal {
  key: string;
  revision: string;
  kind: 'review' | 'feedback' | 'check' | 'conflict';
  summary: string;
  url: string;
  checkName?: string;
  /** Commit the reviewer commented on, when the provider reports it (review threads). */
  reviewedCommit?: string;
}

export interface PRMonitorIncident {
  id: string;
  signal: PRMonitorSignal;
  firstObservedAt: string;
  lastObservedAt: string;
  resolvedAt?: string;
  acknowledgedAt?: string;
  snoozedUntil?: string;
  handledAt?: string;
  attemptCount: number;
  /** Check/conflict failure chain; new provider attempts do not renew its automatic budget. */
  repairChainId?: string;
  /** Set only by confirmed check success or mergeability, never worker completion. */
  repairChainClosedAt?: string;
  queueItemId?: string;
  runId?: string;
  waitingReason?: string;
  resumeCondition?: string;
  lastAttemptAt?: string;
}

export interface PRMonitorRepair {
  id: string;
  mode: 'automatic' | 'manual';
  state: 'pending' | 'queued' | 'running' | 'blocked' | 'finished' | 'cancelled';
  project: string;
  execution: PRRepairExecutionProfile;
  tier?: PRRepairTier;
  escalationReason?: string;
  workspaceId?: string;
  headSha: string;
  incidentIds: string[];
  createdAt: string;
  completedAt?: string;
  queueItemId?: string;
  runId?: string;
  waitingReason?: string;
  nextAdmissionAt?: string;
}

export interface PRProjectMonitorPolicy {
  ownerId: string;
  ownerGeneration?: number;
  project: string;
  revision: number;
  enabled: boolean;
  activatedAt: string;
  updatedAt: string;
  config: Omit<PRMonitorConfig, 'pr' | 'project' | 'teamId'> & {
    /** Opt-in: transition validated runs/PRs automatically to 0-slot long-term monitoring. */
    autoHandoffToLongTermMonitoring?: boolean;
  };
}

export interface PRPublicationRecord {
  pr: MonitoredPRIdentity;
  publishedAt: string;
}

export interface PRMonitor {
  id: string;
  revision: number;
  /** Changes only when policy or lifecycle invalidates an in-flight provider read. */
  observationGeneration?: number;
  ownerId: string;
  ownerGeneration?: number;
  config: PRMonitorConfig;
  lifecycle: PRMonitorLifecycle;
  /** Live gateway projection. Active work suspends checks without changing saved lifecycle. */
  activeRuns?: Array<Pick<import('./runs.js').Run, 'id' | 'slotId' | 'status'>>;
  createdAt: string;
  updatedAt: string;
  originatingRunIds: string[];
  observation?: PRMonitorObservation;
  observationError?: string;
  nextCheckAt?: string;
  incidents: PRMonitorIncident[];
  repairs?: PRMonitorRepair[];
  /** Explicit 0-slot long-term monitoring handoff metadata (ADR-078). */
  longTermMonitoring?: PRLongTermMonitoringState;
  /** Lazy off-slot repair worktree footprint; absent when 0 MB idle. */
  repairWorkspace?: PRRepairWorkspaceSnapshot;
}

export interface PRWatchHandoffParams {
  runId: string;
  policy?: PRMonitorPolicy;
  account?: PRSourceAccount;
  pollIntervalMs?: number;
  watchedChecks?: string[];
  automaticAttemptLimit?: number;
  cooldownMs?: number;
  autoTransition?: boolean;
}
export interface PRWatchHandoffResult {
  monitor: PRMonitor;
  releasedSlotId?: string;
  advancedGraphIds?: string[];
}
export interface PRWatchEscalateParams {
  id: string;
  revision: number;
  project?: string;
  execution: PRSlotExecutionProfile;
  reason?: string;
}
export interface PRWatchPruneWorkspaceParams {
  id: string;
  revision?: number;
  machine?: string;
  workspaceId?: string;
}
export interface PRWatchPruneWorkspaceResult {
  monitor: PRMonitor;
  pruned: boolean;
  reclaimedBytes: number;
}
export interface PRMonitorZeroSlotSummary {
  isZeroSlot: boolean;
  isLongTermMonitored: boolean;
  openIncidentCount: number;
  activeTier: PRRepairTier | null;
  activeRepair?: PRMonitorRepair;
  activeRepairRunId?: string;
  workspaceFootprintLabel: string;
  workspaceBytes: number;
  hasMaterializedWorkspace: boolean;
  hasActiveRepair: boolean;
  canEscalate: boolean;
  canPrune: boolean;
}
export interface PlanMonitoredPRProjection {
  monitorId: string;
  prKey: string;
  repo: string;
  prNumber: number;
  host: string;
  project?: string;
  title: string;
  lifecycle: PRMonitor['lifecycle'];
  isZeroSlot: boolean;
  openIncidentCount: number;
  activeTier: PRRepairTier | null;
  activeTierShortLabel: 'A' | 'B' | 'C' | null;
  activeRepairState?: PRMonitorRepair['state'];
  activeRepairRunId?: string;
  workspaceFootprintLabel: string;
  prsRouteHash: string;
  repairRunRouteHash?: string;
}

export function assertMonitoredPRIdentity(value: unknown): asserts value is MonitoredPRIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('pr must be an object');
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== 'host' && key !== 'repo' && key !== 'number') {
      throw new Error(`pr.${key} is not supported`);
    }
  }
  if (
    typeof obj.host !== 'string' ||
    !obj.host.trim() ||
    obj.host !== obj.host.trim() ||
    obj.host.length > 256 ||
    !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(obj.host) ||
    obj.host.includes('..')
  ) {
    throw new Error('pr.host must be a hostname without a port or path');
  }
  if (
    typeof obj.repo !== 'string' ||
    !obj.repo.trim() ||
    obj.repo !== obj.repo.trim() ||
    obj.repo.length > 256 ||
    !/^[a-z0-9_-][a-z0-9_.-]*\/[a-z0-9_-][a-z0-9_.-]*$/i.test(obj.repo)
  ) {
    throw new Error('pr.repo must be owner/repository');
  }
  if (
    typeof obj.number !== 'number' ||
    !Number.isSafeInteger(obj.number) ||
    obj.number < 1 ||
    obj.number > Number.MAX_SAFE_INTEGER
  ) {
    throw new Error('pr.number must be an integer between 1 and 9007199254740991');
  }
}

export function monitoredPRKey(pr: MonitoredPRIdentity): string {
  assertMonitoredPRIdentity(pr);
  return `${pr.host.toLowerCase()}/${pr.repo.toLowerCase()}#${pr.number}`;
}

/** The PR's CI in one word, or undefined while no check was observed. */
export function monitoredPRCi(
  monitor: Pick<PRMonitor, 'observation'>,
): 'pass' | 'fail' | 'pending' | undefined {
  const checks = monitor.observation?.checks;
  if (!checks?.length) return undefined;
  if (checks.some(({ status }) => status === 'failed')) return 'fail';
  return checks.some(({ status }) => status === 'pending' || status === 'unknown')
    ? 'pending'
    : 'pass';
}

export function monitoredPRUrl(pr: MonitoredPRIdentity): string {
  assertMonitoredPRIdentity(pr);
  return `https://${pr.host.toLowerCase()}/${pr.repo}/pull/${pr.number}`;
}

export interface LongTermHandoffEligibility {
  eligible: boolean;
  reason?: string;
  mode?: 'done' | 'detached-parked' | 'active-ci-watching';
}

/**
 * Shared long-term PR monitoring handoff eligibility predicate used across gateway,
 * Command Center, and Companion.
 */
export function evaluateRunLongTermHandoffEligibility(run: {
  status: string;
  decisions?: readonly { resolvedAt?: string }[];
  park?: { detachedCiWatch?: boolean; slotFreedAt?: string } | null;
}): LongTermHandoffEligibility {
  if ((run.decisions ?? []).some((decision) => !decision.resolvedAt)) {
    return {
      eligible: false,
      reason:
        'Run has unresolved operator decisions; resolve them before moving to long-term monitoring',
    };
  }
  if (run.status === 'done') return { eligible: true, mode: 'done' };
  if (
    run.park?.detachedCiWatch &&
    run.park.slotFreedAt &&
    (run.status === 'paused' || run.status === 'ci-watching')
  ) {
    return { eligible: true, mode: 'detached-parked' };
  }
  if (run.status === 'ci-watching') return { eligible: true, mode: 'active-ci-watching' };
  return {
    eligible: false,
    reason: `Run in status "${run.status}" is not eligible for long-term monitoring handoff; wait until CI watching or completion`,
  };
}
