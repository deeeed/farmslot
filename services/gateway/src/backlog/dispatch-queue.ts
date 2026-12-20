// dispatch-queue.ts — In-memory queue + JSON file persistence
// Items persist across gateway restarts. Auto-dispatches when slots free up.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';

import {
  assertPRExecutionProfile,
  type DispatchPreviewParams,
  type DispatchQueueUpdateParams,
  isPRWorkspaceExecutionChoice,
  isTerminalRunStatus,
  needsGateParkRestore,
  normalizeRunTags,
  parseNativeProfileReference,
  type PressureAdmissionDecision,
  type PRExecutionChoice,
  type PRSlotExecutionChoice,
  type QueueClaim,
  queuedPublicationChoice,
  type QueueItem,
  type QueuePendingDecisionResolution,
  type QueueRestoreTrigger,
  ReviewQaConfigurationError,
  type Run,
  type RunCreateParams,
  type SafetyTier,
  type SlotStatus,
  type StackedRestackContext,
  validateSourceSelections,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import {
  assertReviewPolicy,
  assertReviewSequence,
  assertWarmReviewContext,
  parseReviewRequestContext,
  resolveReviewMode,
  workerModelFromSelection,
} from '@farmslot/review-dispatch';

import { withoutCleanupSignal } from '../core/cleanup-scope.js';
import { isolatedTestPath } from '../core/isolated-test-path.js';
import { GatewayMethodError } from '../core/method-error.js';
import type { InternalDispatchQueueAddParams } from '../core/queue-types.js';
import { EVAL_TRIAL_START_VALIDATION_PREFIX } from '../evals/trial-validation.js';
import {
  isNodeTransportUnavailableError,
  type NodeTransportUnavailableError,
} from '../fleet/node-rpc.js';
import { loadFleetStatus, loadProjectConfig } from '../fleet/state.js';
import { isPackAutoUpdateMaintenanceActive } from '../host-services/pack-auto-update.js';
import {
  capturePressureAdmissionDecisionsLightweight,
  findAffinitySlot,
  isFreeSlot,
  parkPreservedSlotIds,
  resolveDispatchPreviewFromFleet,
} from '../methods/dispatch.js';
import {
  automaticSlotLoads,
  isPinnedSlotSelection,
} from '../methods/dispatch/pressure-admission.js';
import {
  NoDispatchableSlotError,
  projectConfigsFromProjects,
  validateSlotForDispatch,
} from '../methods/dispatch/slot-scoring.js';
import { admitOffSlotRepairQueueChoice } from '../pr-monitoring/repair-admission.js';
import { isStartRefPolicyError, normalizeStartRefRequest } from '../projects/start-ref-policy.js';
import { assertCurrentReviewConfiguration } from '../quality/review-config.js';
import { publishPlanningResources } from '../resources/planning-changes.js';
import {
  assertReviewWorkspaceAdmitted,
  assertReviewWorkspacePlacement,
  inspectReviewWorkspaceTarget,
  isOffSlotPRRepairPlacement,
} from '../review-workspaces/admission.js';
import {
  reviewDefaultTransportReader,
  reviewExecutionChoices,
  withPassReviewDefault,
} from '../review-workspaces/default-transport.js';
import { constrainDirectWorkflowExecution } from '../review-workspaces/direct-defaults.js';
import { bindPRExecutionProfilesToPool } from '../review-workspaces/pool-policy.js';
import { reviewPR } from '../review-workspaces/retention-policy.js';
import {
  assertReviewWorkspaceAdmissionOpen,
  reviewWorkspaceRetirementPending,
  useReviewWorkspaceStorage,
} from '../review-workspaces/storage-use.js';
import { assertReviewNativeRunnerHealthy } from '../runners/native/review-health.js';
import { assertNativeRunner, assertRunnerTransport, normalizeRunner } from '../runners/registry.js';
import { discardUndurableRun, getAllRuns, getRun, runRecordPath } from '../runs/store.js';
import {
  ownsNativeWorker,
  resolveWorkerTransport,
  type WorkerTransportDefault,
} from '../runs/worker-transport.js';
import {
  requireNativeProfileOwner,
  resolveReviewWorkspaceOwner,
} from '../security/native-worker-owner.js';
import {
  isWorkOriginator,
  runWithSystemOriginator,
  runWithWorkOriginator,
  type WorkOriginator,
} from '../security/work-originator.js';
import { beginGoalAdmissionPass } from '../work-graph/goal-policy.js';

import { isQueueCapHeld } from './dispatch-caps.js';
import { isPinnedPRExecution, preparePRQueueAdmission } from './pr-admission.js';
import { queuedCreatorSourcePlanning } from './queued-creator.js';
import { mergePendingRestoreFields } from './restore-queue-helpers.js';
import { migrateQueuedReviewQa } from './review-qa-migration.js';

export interface PendingBacklogDispatchRefusal {
  backlogItemId: string;
  queueItemId: string;
  launchPlanId?: string;
  launchCandidateId?: string;
  reason: string;
}

export type QueueRecord = QueueItem & {
  originator?: WorkOriginator;
  /** Caller intent before the scheduler writes its placement to slotId. */
  requestedSlotId?: string | null;
  /**
   * Durable write-ahead marker persisted on a cancelled queue row until the
   * linked backlog item records its exact AUTH_FORBIDDEN refusal. Replayed on
   * restart so a crash between queue persist and backlog persist never loses
   * the exact refusal reason.
   */
  pendingBacklogRefusal?: PendingBacklogDispatchRefusal;
  /** `transport` came from the operator default, so a new author who cannot own it gets tmux. */
  transportDefaulted?: true;
};

function isPendingBacklogDispatchRefusal(value: unknown): value is PendingBacklogDispatchRefusal {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.backlogItemId === 'string' &&
    candidate.backlogItemId.length > 0 &&
    typeof candidate.queueItemId === 'string' &&
    candidate.queueItemId.length > 0 &&
    typeof candidate.reason === 'string' &&
    candidate.reason.length > 0
  );
}

function setQueueOriginator(record: QueueRecord, originator: WorkOriginator): void {
  Object.defineProperty(record, 'originator', {
    value: structuredClone(originator),
    enumerable: false,
    writable: true,
    configurable: true,
  });
}

/** Operator edits re-author a row. An explicit native row stays native and is refused at dispatch. */
function reauthorQueueItem(record: QueueRecord, originator: WorkOriginator): void {
  setQueueOriginator(record, originator);
  if (!record.transportDefaulted || record.transport !== 'native') return;
  const principalId = originator.kind === 'principal' ? originator.principalId : undefined;
  if (!ownsNativeWorker(() => requireNativeProfileOwner(principalId))) record.transport = 'tmux';
}

function shouldUseIsolatedQueueFile(env: NodeJS.ProcessEnv, argv: readonly string[]): boolean {
  if (env.FARMSLOT_TEST_TMP === '1' || env.NODE_TEST_CONTEXT) return true;
  return argv.some((arg) => /(?:^|[/\\])[^/\\]+\.test\.(?:ts|tsx|js|mjs|cjs)$/.test(arg));
}

function resolveQueueFile(): string {
  const paths = currentFarmPaths('gateway');
  if (
    paths.layout === 'legacy' &&
    !paths.envOverrides.includes('FARMSLOT_DISPATCH_QUEUE_FILE') &&
    shouldUseIsolatedQueueFile(process.env, process.argv)
  ) {
    return isolatedTestPath('farmslot-test-dispatch-queue', '.json');
  }
  return paths.state.dispatchQueue;
}

function QUEUE_FILE(): string {
  return resolveQueueFile();
}
const queue: QueueRecord[] = [];
const unadmittedRestoredReviews = new Set<string>();
let queuePersistChain: Promise<void> = Promise.resolve();
let backlogRefusalSettlementChain: Promise<void> = Promise.resolve();

/** Default exclusive-claim TTL. Holders must re-validate before createRun. */
export const DEFAULT_QUEUE_CLAIM_TTL_MS = 60_000;

type BroadcastFn = (event: string, payload: unknown) => void;
/** createAndStartRun receives the exclusive claim so it can re-validate at the
 * synchronous createRun boundary after its own awaits (imports, ticket fetch, …). */
export type CreateAndStartRunFn = (
  item: QueueRecord,
  claim: QueueClaim,
  callerRequest?: RunCreateParams,
) => Promise<void>;

export interface RestoreParkedRunResult {
  ok: boolean;
  retryable?: boolean;
  code?: string;
  reason?: string;
}

export type RestoreParkedRunFn = (
  item: QueueRecord,
  claim: QueueClaim,
) => Promise<RestoreParkedRunResult>;

let _broadcast: BroadcastFn | null = null;
let _createAndStartRun: CreateAndStartRunFn | null = null;
let _restoreParkedRun: RestoreParkedRunFn | null = null;
let dispatchInFlight: Promise<void> | null = null;

/** True when a queue entry represents a deferred `free-slot` restore (ADR-075). */
export function isRestoreQueueItem(item: Pick<QueueItem, 'kind' | 'queueKind'>): boolean {
  return item.kind === 'restore' || item.queueKind === 'restore';
}

/**
 * Count enabled, live slots configured for `project` on `machine`.
 * Used by ADR-075 constrained-machine (`<= 2` active slots) waitPolicy defaults.
 */
export function countProjectActiveSlotsOnMachine(
  slots: readonly SlotStatus[],
  project: string,
  machine: string,
): number {
  return slots.filter(
    (slot) =>
      slot.project === project &&
      slot.machine === machine &&
      slot.enabled !== false &&
      !slot.missingFromPool,
  ).length;
}

/**
 * Pure check over a queue snapshot: true when at least one queued entry
 * (`dispatch` or `restore`) targets `project` and is eligible for `machineId`
 * (ADR-075 Phase 2 warm-infra affinity).
 */
export function hasQueuedSameProjectWorkInItems(
  items: readonly Pick<
    QueueItem,
    'status' | 'project' | 'kind' | 'queueKind' | 'restoreRunId' | 'restoreMachineId'
  >[],
  project: string,
  machineId?: string,
  excludeRunId?: string,
): boolean {
  return items.some((item) => {
    if (item.status !== 'queued') return false;
    if (item.project !== project) return false;
    if (excludeRunId && isRestoreQueueItem(item) && item.restoreRunId === excludeRunId) {
      return false;
    }
    if (machineId && item.restoreMachineId && item.restoreMachineId !== machineId) {
      return false;
    }
    return true;
  });
}

/**
 * True when the live dispatch queue currently holds immediately eligible queued
 * work (`restore` or `dispatch`) for `project` on `machineId`.
 */
export function hasQueuedSameProjectWork(
  project: string,
  machineId?: string,
  excludeRunId?: string,
): boolean {
  return hasQueuedSameProjectWorkInItems(queue, project, machineId, excludeRunId);
}

/** Thrown when a holder loses exclusive ownership before durable run creation. */
export class QueueClaimLostError extends Error {
  readonly claim: QueueClaim;
  constructor(claim: QueueClaim, phase: string) {
    super(
      `Queue claim lost for ${claim.itemId.slice(0, 8)} at ${phase}; stopping before createRun`,
    );
    this.name = 'QueueClaimLostError';
    this.claim = claim;
  }
}

function clearClaimFields(item: QueueItem): void {
  item.claimHolder = undefined;
  item.claimExpiresAt = undefined;
  // claimEpoch is retained so the next claim still bumps past any prior token.
}

/** Holder + epoch still match (ignore wall-clock TTL). Unchanged epoch ⇒ nobody took over. */
function claimOwnershipMatches(item: QueueItem, claim: QueueClaim): boolean {
  if (item.id !== claim.itemId) return false;
  if (item.status !== 'dispatching') return false;
  if (item.claimHolder !== claim.holderId) return false;
  if ((item.claimEpoch ?? 0) !== claim.epoch) return false;
  return true;
}

function claimStillHeld(item: QueueItem, claim: QueueClaim, nowMs = Date.now()): boolean {
  if (!claimOwnershipMatches(item, claim)) return false;
  if (!item.claimExpiresAt || Date.parse(item.claimExpiresAt) <= nowMs) return false;
  return true;
}

export function initDispatchQueue(
  broadcast: BroadcastFn,
  createAndStartRun: CreateAndStartRunFn,
  restoreParkedRun?: RestoreParkedRunFn,
): void {
  _broadcast = broadcast;
  _createAndStartRun = createAndStartRun;
  if (restoreParkedRun) _restoreParkedRun = restoreParkedRun;
}

/** Override the deferred-restore executor (primarily for tests). */
export function setRestoreParkedRunExecutor(fn: RestoreParkedRunFn | null): void {
  _restoreParkedRun = fn;
}

/** Finish one isolated fixture before another can install callbacks or reload its queue. */
export async function resetDispatchQueueForTests(): Promise<void> {
  if (!shouldUseIsolatedQueueFile(process.env, process.argv))
    throw new Error('resetDispatchQueueForTests is available only in an isolated test runtime');
  _broadcast = null;
  _createAndStartRun = null;
  _restoreParkedRun = null;
  // Removing the rows revokes any callback still waiting before createRun.
  queue.length = 0;
  unadmittedRestoredReviews.clear();
  cancelDispatchRetries();
  try {
    await dispatchInFlight;
    await backlogRefusalSettlementChain;
  } finally {
    // A callback can schedule a claim-loss retry as it finishes above.
    cancelDispatchRetries();
    resetDispatchRetryBackoff();
    await persistQueueNow();
  }
}

/**
 * Re-validate exclusive ownership immediately before durable run creation.
 * Call after every await inside createAndStartRun that precedes createRun /
 * evalTrialStart — a concurrent cancel/replay revokes the claim and must stop
 * a detached callback from creating a second run for the same node.
 *
 * Wall-clock TTL expiry alone is not takeover: if holder+epoch still match we
 * renew the claim and proceed. That avoids a permanent retry cliff when pre-create
 * work (project vars, remote branch probe, …) exceeds DEFAULT_QUEUE_CLAIM_TTL_MS
 * with no competitor. reclaimExpiredClaims still frees truly stranded claims.
 */
export function assertQueueClaimHeld(claim: QueueClaim, phase = 'pre-createRun'): void {
  if (!renewQueueClaim(claim)) {
    throw new QueueClaimLostError(claim, phase);
  }
}

/**
 * Reset expired dispatching claims back to `queued` so a crashed/slow
 * dispatcher cannot permanently strand a row until gateway restart.
 */
export function reclaimExpiredClaims(nowMs = Date.now()): number {
  let reclaimed = 0;
  let dropped = 0;
  for (let i = queue.length - 1; i >= 0; i--) {
    const item = queue[i];
    if (!item || item.status !== 'dispatching') continue;
    // Handoff already produced a Run: never reclaim/requeue even if the claim TTL
    // expired mid-persist. Drop the row when the stamped run still exists.
    if (item.runId) {
      const stamped = getRun(item.runId);
      if (stamped) {
        queue.splice(i, 1);
        dropped += 1;
        continue;
      }
    }
    if (item.claimExpiresAt && Date.parse(item.claimExpiresAt) > nowMs) continue;
    // Missing expiresAt is treated as expired: a claim without TTL is invalid.
    item.status = 'queued';
    item.runId = undefined;
    item.claimEpoch = (item.claimEpoch ?? 0) + 1;
    clearClaimFields(item);
    reclaimed += 1;
  }
  if (reclaimed > 0 || dropped > 0) {
    schedulePersist('reclaim-expired');
    broadcastQueue();
  }
  return reclaimed + dropped;
}

function normalizedTrialSuffix(trialId: string): string {
  return trialId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[_.-]+|[_.-]+$/g, '')
    .slice(0, 40);
}

function runMatchesEvalQueueCell(runTrialId: string | undefined, cellTrialId: string): boolean {
  // evalTrialStart normalizes an explicit UI cell trial id into a stable
  // trialIdFor(...) suffix. Reconcile the persisted queue through that suffix
  // so a gateway restart does not relaunch an already-created eval run.
  if (!runTrialId) return false;
  if (runTrialId === cellTrialId) return true;
  const suffix = normalizedTrialSuffix(cellTrialId);
  return Boolean(suffix) && runTrialId.endsWith(`-${suffix}`);
}

// ─── Persistence ───

async function persist(): Promise<void> {
  // Atomic write: tmp + rename so a crash mid-write cannot leave a truncated
  // queue file that drops items on restart.
  const tmpPath = `${QUEUE_FILE()}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  const storedQueue = queue.map((item) => ({
    ...item,
    ...(item.originator ? { originator: item.originator } : {}),
  }));
  await writeFile(tmpPath, JSON.stringify(storedQueue, null, 2), 'utf-8');
  await rename(tmpPath, QUEUE_FILE());
}

function enqueuePersist(reason: string): Promise<void> {
  queuePersistChain = queuePersistChain
    .catch(() => undefined)
    .then(() => persist())
    .catch((err) => {
      console.error(`[dispatch-queue] persist failed after ${reason}: ${(err as Error).message}`);
      throw err;
    });
  return queuePersistChain;
}

function schedulePersist(reason: string): void {
  enqueuePersist(reason).catch(() => undefined);
}

export async function persistQueueNow(): Promise<void> {
  await enqueuePersist('explicit');
}

export function getPendingBacklogRefusals(): PendingBacklogDispatchRefusal[] {
  const refusals: PendingBacklogDispatchRefusal[] = [];
  for (const item of queue) {
    if (
      item.status === 'cancelled' &&
      isPendingBacklogDispatchRefusal(item.pendingBacklogRefusal)
    ) {
      refusals.push(structuredClone(item.pendingBacklogRefusal));
    }
  }
  return refusals;
}

export async function clearPendingBacklogRefusals(queueItemIds: readonly string[]): Promise<void> {
  if (queueItemIds.length === 0) return;
  const targets = new Set(queueItemIds);
  let changed = false;
  for (const item of queue) {
    if (targets.has(item.id) && item.pendingBacklogRefusal) {
      delete item.pendingBacklogRefusal;
      changed = true;
    }
  }
  if (changed) {
    await enqueuePersist('clear-pending-backlog-refusals');
  }
}

export async function flushPendingBacklogRefusals(): Promise<void> {
  await backlogRefusalSettlementChain;
}

function enqueueBacklogRefusalSettlement(
  refusal: PendingBacklogDispatchRefusal,
  queuePersisted: Promise<void>,
): void {
  backlogRefusalSettlementChain = backlogRefusalSettlementChain
    .then(async () => {
      await queuePersisted;
      const { markBacklogQueueDispatchFailed } = await import('./store.js');
      await markBacklogQueueDispatchFailed(refusal);
      await clearPendingBacklogRefusals([refusal.queueItemId]);
    })
    .catch((err) => {
      // Recovery is durable: pendingBacklogRefusal remains persisted on the
      // cancelled queue row and is replayed into the backlog on restart.
      console.error(
        `[dispatch-queue] backlog refusal settlement deferred for ${refusal.queueItemId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
}

/** Non-terminal run that already owns this queue handoff identity (restart reconcile). */
function findNonTerminalHandoffOwner(item: QueueItem): Run | undefined {
  return getAllRuns().find((run) => {
    if (isTerminalRunStatus(run.status)) return false;
    if (
      item.workGraphId &&
      item.workNodeId &&
      run.workGraphId === item.workGraphId &&
      run.workNodeId === item.workNodeId
    ) {
      // Launch-plan siblings share graph/node; require matching candidate when present.
      // Attempt rules (non-terminal runs only — terminal priors still allow true retries):
      // - equal attempt (including both undefined) → drop (handoff complete)
      // - both defined and unequal (N live vs N+1 row) → drop (revive/drop crash)
      // - mixed defined/undefined → keep row (legacy restart matrix)
      if (item.launchCandidateId) {
        if (
          run.launchCandidateId !== item.launchCandidateId ||
          run.launchPlanId !== item.launchPlanId
        ) {
          return false;
        }
        if (run.launchAttempt === item.launchAttempt) return true;
        return run.launchAttempt !== undefined && item.launchAttempt !== undefined;
      }
      return !run.launchCandidateId;
    }
    if (item.backlogItemId && run.backlogItemId === item.backlogItemId) {
      if (item.launchCandidateId) {
        if (
          run.launchCandidateId !== item.launchCandidateId ||
          run.launchPlanId !== item.launchPlanId
        ) {
          return false;
        }
        if (run.launchAttempt === item.launchAttempt) return true;
        return run.launchAttempt !== undefined && item.launchAttempt !== undefined;
      }
      return !run.launchCandidateId;
    }
    return false;
  });
}

function restoreQueueRecord(record: QueueRecord): void {
  const pr = reviewPR(record);
  if (record.flowType === 'review-pr' && pr && reviewWorkspaceRetirementPending(pr))
    unadmittedRestoredReviews.add(record.id);
  queue.push(record);
}

export async function loadQueue(): Promise<void> {
  queue.length = 0;
  unadmittedRestoredReviews.clear();
  try {
    const raw = await readFile(QUEUE_FILE(), 'utf-8');
    const items: QueueRecord[] = JSON.parse(raw);
    for (const item of items) {
      assertCurrentReviewConfiguration(item, 'queued dispatch');
      if (item.reviewSequence) assertReviewSequence(item.reviewSequence, { maxRows: 5 });
      const { originator: storedOriginator, ...publicItem } = item;
      const normalized: QueueRecord = {
        ...publicItem,
        kind: item.kind ?? (item.queueKind === 'restore' ? 'restore' : 'dispatch'),
        queueKind: item.queueKind ?? (item.kind === 'restore' ? 'restore' : 'dispatch'),
      };
      // Reconcile deferred restore rows on startup: drop if the run is gone,
      // terminal, or no longer owes a freed-slot restore; otherwise reset any
      // in-flight claim back to queued so the priority lane retries cleanly.
      if (isRestoreQueueItem(normalized)) {
        const targetRun = normalized.restoreRunId ? getRun(normalized.restoreRunId) : undefined;
        if (
          normalized.status === 'cancelled' ||
          !targetRun ||
          isTerminalRunStatus(targetRun.status) ||
          !needsGateParkRestore(targetRun)
        ) {
          continue;
        }
        if (storedOriginator && isWorkOriginator(storedOriginator)) {
          setQueueOriginator(normalized, storedOriginator);
        }
        if (normalized.status === 'dispatching') {
          normalized.status = 'queued';
          clearClaimFields(normalized);
        }
        restoreQueueRecord(normalized);
        continue;
      }
      // An invalid row refuses only itself: it stays queued, cannot fire, and
      // says why. A missing originator already fails closed at fire time.
      if (storedOriginator && !isWorkOriginator(storedOriginator))
        normalized.waitingReason = 'Stored originator is invalid; queue the work again';
      else if (normalized.delegatedOwnerPrincipalId && !delegatesStaticReview(normalized)) {
        delete normalized.delegatedOwnerPrincipalId;
        normalized.waitingReason = 'Only a direct static review can be delegated; queue it again';
      } else if (storedOriginator) setQueueOriginator(normalized, storedOriginator);
      if (normalized.status === 'cancelled') {
        if (isPendingBacklogDispatchRefusal(normalized.pendingBacklogRefusal)) {
          restoreQueueRecord(normalized);
        }
        continue;
      }
      if (normalized.status === 'queued') {
        // Crash after create/revive can leave a still-queued disk row while a
        // live Run already owns the work — drop rather than double-dispatch.
        const liveOwner = findNonTerminalHandoffOwner(normalized);
        if (liveOwner) {
          console.log(
            `[dispatch-queue] reconciled queued item ${normalized.id.slice(0, 8)} to existing run ${liveOwner.id.slice(0, 8)}`,
          );
          continue;
        }
        restoreQueueRecord(normalized);
        continue;
      }
      if (normalized.status === 'dispatching') {
        // Handoff already completed: row carries runId for a Run that exists
        // (live or already terminal). Never requeue completed handoffs — a
        // terminal stamped run means create finished and the work already ran.
        if (normalized.runId) {
          const stamped = getAllRuns().find((run) => run.id === normalized.runId);
          if (stamped) {
            console.log(
              `[dispatch-queue] reconciled dispatching item ${normalized.id.slice(0, 8)} to stamped run ${stamped.id.slice(0, 8)} (status=${stamped.status})`,
            );
            continue;
          }
        }
        if (normalized.queueKind === 'eval-cell' && normalized.evalCell) {
          const evalCell = normalized.evalCell;
          const matchingRun = getAllRuns().find((run) => {
            const evalState = run.engineState?.evalExperiment;
            return (
              runMatchesEvalQueueCell(evalState?.trialId, evalCell.trialId) &&
              evalState?.capGroupId === evalCell.capGroupId
            );
          });
          if (matchingRun) {
            console.log(
              `[dispatch-queue] reconciled dispatching eval item ${normalized.id.slice(0, 8)} to run ${matchingRun.id.slice(0, 8)}`,
            );
            continue;
          }
        }
        if (normalized.backlogItemId && normalized.launchPlanId && normalized.launchCandidateId) {
          // A launch-candidate row's run carries the row's launchAttempt. If that
          // run already exists, the dequeue -> run handoff completed before
          // shutdown: drop the row, or a re-dispatch would create a second run
          // with the SAME attempt and equal-attempt observations would alternate
          // candidate ownership. Strict attempt equality keeps a
          // genuine retry row (higher attempt than an old terminal run) alive;
          // undefined === undefined covers legacy rows/runs without attempts.
          const matchingRun = getAllRuns().find(
            (run) =>
              run.backlogItemId === normalized.backlogItemId &&
              run.launchPlanId === normalized.launchPlanId &&
              run.launchCandidateId === normalized.launchCandidateId &&
              run.launchAttempt === normalized.launchAttempt,
          );
          if (matchingRun) {
            console.log(
              `[dispatch-queue] reconciled dispatching launch-candidate item ${normalized.id.slice(0, 8)} to run ${matchingRun.id.slice(0, 8)}`,
            );
            continue;
          }
        }
        // Ordinary backlog / work-graph / direct queue rows: match a non-terminal
        // run that already owns this handoff so restart does not requeue work that
        // finished create before the queue row was dropped.
        const ordinaryMatch = findNonTerminalHandoffOwner(normalized);
        if (ordinaryMatch) {
          console.log(
            `[dispatch-queue] reconciled dispatching item ${normalized.id.slice(0, 8)} to existing run ${ordinaryMatch.id.slice(0, 8)}`,
          );
          continue;
        }
        // Gateway shutdown between dequeue and run creation leaves no durable
        // run to reconcile, so reset the item and let normal queue dispatch try
        // again instead of dropping it on restart. Clear any stale claim so a
        // fresh claimQueueItem is required.
        normalized.status = 'queued';
        normalized.runId = undefined;
        clearClaimFields(normalized);
        restoreQueueRecord(normalized);
      }
    }
    console.log(`[dispatch-queue] loaded ${queue.length} queued items from disk`);

    schedulePersist('load-reconcile');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw err;
  }
}

// ─── Public API ───

function assertAllowedSlots(allowedSlots: string[] | null | undefined, action: string): void {
  if (Array.isArray(allowedSlots) && allowedSlots.length === 0) {
    throw new Error(`Cannot ${action}: active slot filters resolved to no matching slots`);
  }
}

function normalizeAllowedSlots(allowedSlots: string[] | null | undefined): string[] | null {
  return Array.isArray(allowedSlots) && allowedSlots.length > 0 ? [...allowedSlots] : null;
}

/** Rule, submission and repair work (prWork) never delegates authorship. */
function delegatesStaticReview(
  item: Pick<QueueItem, 'flowType' | 'reviewValidationDepth' | 'prWork'>,
): boolean {
  return (
    item.flowType === 'review-pr' && item.reviewValidationDepth !== 'full-live' && !item.prWork
  );
}

function assertEvalQueueItem(params: InternalDispatchQueueAddParams): void {
  if ((params.queueKind ?? 'dispatch') !== 'eval-cell') return;
  const cell = params.evalCell;
  if (!cell?.capGroupId?.trim()) throw new Error('Cannot queue eval cell: missing capGroupId');
  if (!cell.cellId?.trim()) throw new Error('Cannot queue eval cell: missing cellId');
  if (!cell.experimentManifestPath?.trim())
    throw new Error('Cannot queue eval cell: missing experimentManifestPath');
  if (!cell.trialId?.trim()) throw new Error('Cannot queue eval cell: missing trialId');
  if (!cell.trialStartParams || typeof cell.trialStartParams !== 'object')
    throw new Error('Cannot queue eval cell: missing trialStartParams');
}

export function addItem(
  params: InternalDispatchQueueAddParams,
  originator: WorkOriginator,
  {
    delegatedOwnerPrincipalId,
    transportDefault,
  }: {
    /** Set only by a live admin dispatch.queue.add that delegated static review. */
    delegatedOwnerPrincipalId?: string;
    /** From `queueTransportDefault`; omitted leaves an open transport to run creation. */
    transportDefault?: WorkerTransportDefault;
  } = {},
): QueueItem {
  if (params.flowType === 'review-pr') assertReviewWorkspaceAdmissionOpen(params);
  if (delegatedOwnerPrincipalId && !delegatesStaticReview(params))
    throw new Error('Only a direct static review can be delegated');
  if (params.sourceSelections !== undefined) {
    const errors = validateSourceSelections(params.sourceSelections);
    if (errors.length) throw new Error(errors.join(' '));
  }
  assertCurrentReviewConfiguration(params, 'dispatch');
  if (params.reviewSequence) assertReviewSequence(params.reviewSequence, { maxRows: 5 });
  if (params.reviewSequenceContext)
    parseReviewRequestContext(params.reviewSequenceContext, params.reviewSequence?.length ?? 0);
  if (params.reviewPolicy) assertReviewPolicy(params.reviewPolicy);
  if (params.reviewSequence)
    assertWarmReviewContext(params.reviewSequence, params.reviewSequenceContext);
  if (params.workflowExecution) assertPRExecutionProfile(params.workflowExecution);
  const explicitTransport =
    params.transport ?? (params.parentRunId ? getRun(params.parentRunId)?.transport : undefined);
  if (
    explicitTransport !== undefined &&
    explicitTransport !== 'tmux' &&
    explicitTransport !== 'native'
  )
    throw new Error('Unknown queued worker transport');
  const normalizedRunner = params.runner ? normalizeRunner(params.runner) : undefined;
  if (normalizedRunner && explicitTransport) {
    assertRunnerTransport(normalizedRunner, explicitTransport);
  }
  const principalId = originator.kind === 'principal' ? originator.principalId : undefined;
  const requireOwner = () =>
    params.reviewWorkspaceTarget
      ? resolveReviewWorkspaceOwner(delegatedOwnerPrincipalId ?? principalId)
      : requireNativeProfileOwner(principalId);
  const transport = resolveWorkerTransport({
    requested: explicitTransport,
    runner: normalizedRunner,
    hasParent: Boolean(params.parentRunId),
    transportDefault,
    queueKind: params.queueKind,
    requireOwner,
  });
  const selectedProfile = params.nativeProfile;
  if (selectedProfile !== undefined && transport !== 'native')
    throw new Error('Native profile selection requires native worker transport');
  const nativeProfile =
    selectedProfile === undefined ? undefined : parseNativeProfileReference(selectedProfile);
  if (nativeProfile && normalizedRunner && normalizedRunner !== nativeProfile.runner)
    throw new Error('Selected native profile belongs to another worker runner');
  if (transport === 'native') {
    if (normalizedRunner) assertNativeRunner(normalizedRunner);
    requireOwner();
    if (params.queueKind && params.queueKind !== 'dispatch')
      throw new Error('Native worker transport is only supported for dispatch queue items');
  }
  assertAllowedSlots(params.allowedSlots, 'queue dispatch');
  assertEvalQueueItem(params);
  if (params.prWork) {
    const existing = queue.find(
      (item) => item.status !== 'cancelled' && item.prWork?.id === params.prWork?.id,
    );
    if (existing) return publicQueueItem(existing);
    const run = getAllRuns().find((item) => item.prWork?.id === params.prWork?.id);
    if (run) throw new Error(`PR automation work already created run ${run.id}`);
  }
  if (params.backlogItemId && params.launchPlanId && params.launchCandidateId) {
    const existing = queue.find(
      (item) =>
        item.status !== 'cancelled' &&
        item.backlogItemId === params.backlogItemId &&
        item.launchPlanId === params.launchPlanId &&
        item.launchCandidateId === params.launchCandidateId,
    );
    if (existing) return publicQueueItem(existing);
    const existingRun = getAllRuns().find(
      (run) =>
        run.backlogItemId === params.backlogItemId &&
        run.launchPlanId === params.launchPlanId &&
        run.launchCandidateId === params.launchCandidateId,
    );
    if (existingRun && !isTerminalRunStatus(existingRun.status)) {
      throw new Error(
        `Launch candidate ${params.launchCandidateId} already has active run ${existingRun.id}`,
      );
    }
  }
  const startRef = normalizeStartRefRequest(params);
  const tags = normalizeRunTags(params.tags);
  const item: QueueRecord = {
    sourceSelections: params.sourceSelections
      ? structuredClone(params.sourceSelections)
      : undefined,
    id: randomUUID(),
    kind: 'dispatch',
    prWork: params.prWork ? structuredClone(params.prWork) : undefined,
    queueKind: params.queueKind ?? 'dispatch',
    backlogItemId: params.backlogItemId,
    workGraphId: params.workGraphId,
    workNodeId: params.workNodeId,
    launchPlanId: params.launchPlanId,
    launchCandidateId: params.launchCandidateId,
    launchGroupId: params.launchGroupId,
    launchSlotPolicy: params.launchSlotPolicy,
    launchAttempt: params.launchAttempt,
    label: params.label,
    flowType: params.flowType,
    ...(delegatedOwnerPrincipalId ? { delegatedOwnerPrincipalId } : {}),
    ...(transport ? { transport } : {}),
    ...(transportDefault && !nativeProfile ? { transportDefaulted: true as const } : {}),
    ...(nativeProfile ? { nativeProfile } : {}),
    ...(params.skipPrepare !== undefined ? { skipPrepare: params.skipPrepare } : {}),
    project: params.project,
    ticketOrPr: params.ticketOrPr,
    familyId: params.familyId,
    parentRunId: params.parentRunId ?? null,
    familyRootTicketOrPr: params.familyRootTicketOrPr,
    lane: params.lane,
    variant: params.variant ?? null,
    taskTemplate: params.taskTemplate ? { ...params.taskTemplate } : undefined,
    executionTemplateId: params.executionTemplateId,
    qaProfileId: params.qaProfileId,
    qaInputs: params.qaInputs ? structuredClone(params.qaInputs) : undefined,
    reviewQaContract: params.reviewQaContract
      ? structuredClone(params.reviewQaContract)
      : undefined,
    executionTemplate: params.executionTemplate ? { ...params.executionTemplate } : undefined,
    domain: params.domain,
    app: params.app,
    prepareProfile: params.prepareProfile,
    waitPolicy: params.waitPolicy,
    model: params.model,
    runner: nativeProfile?.runner ?? params.runner,
    scripted: params.scripted,
    effort: params.effort,
    mode: params.mode,
    devInteractiveProfile: params.devInteractiveProfile,
    ...(tags.length > 0 ? { tags } : {}),
    initialContext: params.initialContext,
    ticketData: params.ticketData,
    devChecklist: params.devChecklist,
    slotId: params.slotId,
    requestedSlotId: params.slotId ?? null,
    reviewWorkspaceTarget: params.reviewWorkspaceTarget
      ? structuredClone(params.reviewWorkspaceTarget)
      : undefined,
    ...(params.workflowExecution
      ? { workflowExecution: structuredClone(params.workflowExecution) }
      : {}),
    allowedSlots: normalizeAllowedSlots(params.allowedSlots),
    branch: params.branch ?? null,
    completionPolicy: params.completionPolicy,
    pipelineReview: params.pipelineReview,
    ...(params.archivedPriorRunIds?.length
      ? { archivedPriorRunIds: [...params.archivedPriorRunIds] }
      : {}),
    startRef,
    reviewPolicy: params.reviewPolicy,
    reviewMode: params.reviewMode,
    reviewValidationDepth: params.reviewValidationDepth,
    ...queuedPublicationChoice(params),
    reviewSequence: params.reviewSequence,
    reviewSequenceContext: params.reviewSequenceContext,
    reviewContext: params.reviewContext,
    evalCell: params.evalCell,
    priority: params.priority ?? 10,
    createdAt: new Date().toISOString(),
    status: 'queued',
  };
  setQueueOriginator(item, originator);
  queue.push(item);
  schedulePersist('add');
  console.log(
    `[dispatch-queue] added item ${item.id.slice(0, 8)} for ${item.project}/${item.ticketOrPr}`,
  );
  broadcastQueue();
  if (params.autoDispatch !== false) {
    tryDispatchNext().catch((err) => {
      console.error(`[dispatch-queue] auto-dispatch after add failed: ${(err as Error).message}`);
    });
  }
  return publicQueueItem(item);
}

export interface EnqueueRestoreParams {
  runId: string;
  project: string;
  machineId?: string;
  slotId?: string;
  trigger: QueueRestoreTrigger;
  priority?: number;
  label?: string;
  pendingDecisionResolution?: QueuePendingDecisionResolution;
  restackContext?: StackedRestackContext;
  autoDispatch?: boolean;
}

/** Idempotently enqueue a deferred `restore` item into the high-priority `restore` lane (ADR-075). */
export function enqueueRestore(
  params: EnqueueRestoreParams,
  originator: WorkOriginator = { kind: 'system' },
): QueueItem {
  const runId = params.runId.trim();
  if (!runId) throw new Error('enqueueRestore requires a non-empty runId');
  const existing = queue.find(
    (item) =>
      item.status !== 'cancelled' && isRestoreQueueItem(item) && item.restoreRunId === runId,
  );
  if (existing) {
    const merged = mergePendingRestoreFields(existing, params);
    if (merged.reoriginated) setQueueOriginator(existing, originator);
    if (merged.changed) {
      schedulePersist('enqueue-restore-update');
      broadcastQueue();
    }
    return publicQueueItem(existing);
  }
  const run = getRun(runId);
  const slotId = params.slotId ?? run?.park?.slotId ?? run?.slotId ?? undefined;
  const machineId = params.machineId ?? run?.park?.machine;
  const item: QueueRecord = {
    id: randomUUID(),
    kind: 'restore',
    queueKind: 'restore',
    restoreRunId: runId,
    restoreTrigger: params.trigger,
    ...(machineId ? { restoreMachineId: machineId } : {}),
    ...(params.pendingDecisionResolution
      ? { pendingDecisionResolution: structuredClone(params.pendingDecisionResolution) }
      : {}),
    ...(params.restackContext ? { restackContext: structuredClone(params.restackContext) } : {}),
    label: params.label ?? `Restore ${run?.ticketOrPr ?? runId.slice(0, 8)} (${params.trigger})`,
    flowType: run?.flowType ?? 'dev',
    project: params.project,
    ticketOrPr: run?.ticketOrPr ?? runId,
    slotId,
    requestedSlotId: slotId ?? null,
    branch: run?.park?.preservedWorkspace?.branch ?? run?.branch ?? null,
    priority: params.priority ?? 0,
    createdAt: new Date().toISOString(),
    status: 'queued',
  };
  setQueueOriginator(item, originator);
  queue.push(item);
  schedulePersist('enqueue-restore');
  console.log(
    `[dispatch-queue] enqueued deferred restore ${item.id.slice(0, 8)} for run ${runId.slice(0, 8)} (${params.trigger})`,
  );
  broadcastQueue();
  if (params.autoDispatch !== false) {
    tryDispatchNext().catch((err) => {
      console.error(
        `[dispatch-queue] auto-dispatch after enqueueRestore failed: ${(err as Error).message}`,
      );
    });
  }
  return publicQueueItem(item);
}

function removeItemAtIndex(idx: number, reason: string): void {
  const [removed] = queue.splice(idx, 1);
  if (!removed) return;
  // Bump epoch so any holder still holding a token discovers the loss.
  removed.claimEpoch = (removed.claimEpoch ?? 0) + 1;
  clearClaimFields(removed);
  schedulePersist(reason);
  console.log(`[dispatch-queue] removed item ${removed.id.slice(0, 8)} (${reason})`);
  broadcastQueue();
}

/** Internal removal for backlog.dequeue and orphan reconciliation. */
export function removeQueueItemInternal(itemId: string, reason = 'internal-remove'): void {
  const idx = queue.findIndex((q) => q.id === itemId);
  if (idx < 0) throw new Error(`Queue item not found: ${itemId}`);
  removeItemAtIndex(idx, reason);
}

/**
 * Remove a queue row and await durable persist. Used by the claim handoff so
 * createRun is on disk and the queue drop is on disk before further awaits.
 * Returns false when the row was already gone.
 */
export async function removeQueueItemInternalNow(
  itemId: string,
  reason = 'internal-remove',
): Promise<boolean> {
  const idx = queue.findIndex((q) => q.id === itemId);
  if (idx < 0) return false;
  removeItemAtIndex(idx, reason);
  await persistQueueNow();
  return true;
}

/**
 * Stamp runId on a claimed/dispatching row immediately after createRun (in
 * memory + schedulePersist). Concurrent replay refuses reclaim when runId is
 * set. Prefer {@link stampQueueItemRunIdNow} on the queue handoff path so the
 * stamp is durable before the run file write.
 */
export function stampQueueItemRunId(itemId: string, runId: string): void {
  const item = queue.find((q) => q.id === itemId);
  if (!item) return;
  item.runId = runId;
  schedulePersist('stamp-run-id');
}

/**
 * Stamp runId and await durable queue persist. Used by the claim handoff so a
 * crash between createRun and run-file persist still leaves a stamped row that
 * restart reconciliation can drop against the (possibly still-writing) Run.
 */
export async function stampQueueItemRunIdNow(itemId: string, runId: string): Promise<void> {
  const item = queue.find((q) => q.id === itemId);
  if (!item) {
    throw new Error(
      `stampQueueItemRunIdNow: queue item ${itemId.slice(0, 8)} missing — cannot stamp run ${runId.slice(0, 8)}`,
    );
  }
  item.runId = runId;
  await persistQueueNow();
}

export function removeItem(itemId: string): void {
  const idx = queue.findIndex((q) => q.id === itemId);
  if (idx < 0) throw new Error(`Queue item not found: ${itemId}`);
  if (queue[idx]?.backlogItemId) {
    throw new Error('Cannot remove backlog-linked queue item directly; use backlog.dequeue');
  }
  removeItemAtIndex(idx, 'remove');
}

// ─── Exclusive claim protocol (MANUAL-000053) ───

export type QueueClaimMutateOptions = {
  ttlMs?: number;
  /**
   * Skip persist + broadcast. Used for transient claim/release while probing
   * slot eligibility (disk still resets dispatching-without-runId on load).
   */
  quiet?: boolean;
};

/**
 * Atomically claim a queued row for exclusive dispatch. Records holder + epoch
 * and transitions status to `dispatching`. Returns null when the row is gone,
 * already claimed, or otherwise not claimable.
 */
export function claimQueueItem(
  itemId: string,
  holderId: string,
  options?: QueueClaimMutateOptions,
): QueueClaim | null {
  if (!holderId.trim()) return null;
  const item = queue.find((q) => q.id === itemId);
  if (!item || item.status !== 'queued') return null;
  const now = Date.now();
  const ttlMs = options?.ttlMs ?? DEFAULT_QUEUE_CLAIM_TTL_MS;
  const epoch = (item.claimEpoch ?? 0) + 1;
  const expiresAt = new Date(now + Math.max(1, ttlMs)).toISOString();
  item.status = 'dispatching';
  item.claimHolder = holderId;
  item.claimEpoch = epoch;
  item.claimExpiresAt = expiresAt;
  if (!options?.quiet) {
    schedulePersist('claim');
    broadcastQueue();
  }
  return { itemId, holderId, epoch, expiresAt };
}

/**
 * Extend claimExpiresAt for a still-owned claim (holder+epoch match).
 * Wall-clock expiry alone does not block renew — only a revoke/reclaim that
 * bumps epoch or clears the holder does. Memory-only by default (no
 * persist/broadcast per renewal). Returns the updated claim token, or null
 * when ownership is lost.
 */
export function renewQueueClaim(
  claim: QueueClaim,
  options?: { ttlMs?: number },
): QueueClaim | null {
  const item = queue.find((q) => q.id === claim.itemId);
  if (!item || !claimOwnershipMatches(item, claim)) return null;
  const ttlMs = options?.ttlMs ?? DEFAULT_QUEUE_CLAIM_TTL_MS;
  const expiresAt = new Date(Date.now() + Math.max(1, ttlMs)).toISOString();
  item.claimExpiresAt = expiresAt;
  claim.expiresAt = expiresAt;
  return { itemId: claim.itemId, holderId: claim.holderId, epoch: claim.epoch, expiresAt };
}

/**
 * Revoke-and-take exclusive ownership for replay soft-lock. Unlike
 * claimQueueItem (queued-only), this may take over a dispatching row that has
 * not yet stamped a live Run — matching prior hand-rolled soft-lock semantics.
 */
export function claimQueueItemForReplay(
  itemId: string,
  holderId: string,
  options?: QueueClaimMutateOptions,
): QueueClaim | null {
  if (!holderId.trim()) return null;
  const item = queue.find((q) => q.id === itemId);
  if (!item) return null;
  if (item.status !== 'queued' && item.status !== 'dispatching') return null;
  // Never steal a stamped handoff mid-create.
  if (item.runId) {
    const stamped = getRun(item.runId);
    if (stamped && !isTerminalRunStatus(stamped.status)) return null;
  }
  const now = Date.now();
  const ttlMs = options?.ttlMs ?? 120_000;
  const epoch = (item.claimEpoch ?? 0) + 1;
  const expiresAt = new Date(now + Math.max(1, ttlMs)).toISOString();
  item.status = 'dispatching';
  item.claimHolder = holderId;
  item.claimEpoch = epoch;
  item.claimExpiresAt = expiresAt;
  if (!options?.quiet) {
    schedulePersist('claim-replay');
    broadcastQueue();
  }
  return { itemId, holderId, epoch, expiresAt };
}

/** True when the live queue row still holds this exact claim and it has not expired. */
export function isQueueClaimHeld(claim: QueueClaim, nowMs = Date.now()): boolean {
  const item = queue.find((q) => q.id === claim.itemId);
  if (!item) return false;
  return claimStillHeld(item, claim, nowMs);
}

/**
 * Release a held claim back to `queued` so another dispatcher can try.
 * No-op (returns false) when the claim is already lost.
 * Ownership match is enough (wall-clock expiry alone does not block release).
 */
export function releaseQueueClaim(claim: QueueClaim, options?: { quiet?: boolean }): boolean {
  const item = queue.find((q) => q.id === claim.itemId);
  if (!item || !claimOwnershipMatches(item, claim)) return false;
  item.status = 'queued';
  item.runId = undefined;
  clearClaimFields(item);
  if (!options?.quiet) {
    schedulePersist('release-claim');
    broadcastQueue();
  }
  return true;
}

/**
 * Cancel a graph-linked queue row (queued or claimed/dispatching) and optionally
 * run a dependent mutation that must succeed with the removal.
 *
 * Commit order (so queue disk and dependent fail together from the caller's view):
 * 1. Detach from memory (revokes any claim).
 * 2. Await durable queue persist without the row.
 * 3. Run `commitDependent`.
 * 4. If dependent throws: restore the row, await re-persist, rethrow.
 *
 * A crash after step 2 and before step 3 leaves the queue without the row and
 * the dependent unapplied — restart does not re-dispatch a cancelled graph row.
 */
export async function cancelGraphQueuedItem(params: {
  workGraphId: string;
  workNodeId: string;
  reason: string;
  /**
   * Dependent mutation that must succeed after the queue removal is durable
   * (e.g. backlog needs-attention). Invoked after queue persist.
   */
  commitDependent?: (item: QueueItem) => void | Promise<void>;
}): Promise<boolean> {
  return useReviewWorkspaceStorage(async () => {
    const idx = queue.findIndex(
      (item) =>
        (item.status === 'queued' || item.status === 'dispatching') &&
        item.workGraphId === params.workGraphId &&
        item.workNodeId === params.workNodeId,
    );
    if (idx < 0) return false;
    const candidate = queue[idx];
    // Handoff already won: create stamped a live Run. Do not tear down the row
    // (or its claim epoch) out from under the dispatcher that just created it.
    if (candidate?.runId) {
      const stamped = getRun(candidate.runId);
      if (stamped && !isTerminalRunStatus(stamped.status)) {
        console.log(
          `[dispatch-queue] skip cancel of ${candidate.id.slice(0, 8)}: stamped live run ${stamped.id.slice(0, 8)}`,
        );
        return false;
      }
    }
    const [item] = queue.splice(idx, 1);
    if (!item) return false;
    // Revoke claim so any in-flight dispatcher fails re-validation.
    item.claimEpoch = (item.claimEpoch ?? 0) + 1;
    clearClaimFields(item);

    // Durable removal first — if this throws, restore memory so the row is not lost.
    try {
      await enqueuePersist('graph-dependency-regressed');
    } catch (err) {
      item.status = 'queued';
      item.runId = undefined;
      clearClaimFields(item);
      queue.splice(Math.min(idx, queue.length), 0, item);
      broadcastQueue();
      throw err;
    }

    if (params.commitDependent) {
      try {
        await params.commitDependent(item);
      } catch (err) {
        // Dependent failed after durable remove: put the row back and re-persist
        // so queue and dependent agree (row present, dependent not applied).
        item.status = 'queued';
        item.runId = undefined;
        clearClaimFields(item);
        queue.splice(Math.min(idx, queue.length), 0, item);
        try {
          await enqueuePersist('graph-cancel-dependent-failed');
        } catch (persistErr) {
          broadcastQueue();
          throw new Error(
            `Dependent mutation failed (${(err as Error).message}) and restoring the queue row to disk also failed (${(persistErr as Error).message})`,
            { cause: err },
          );
        }
        broadcastQueue();
        throw err;
      }
    }

    console.log(
      `[dispatch-queue] cancelled graph queue item ${item.id.slice(0, 8)}: ${params.reason}`,
    );
    broadcastQueue();
    return true;
  });
}

const REVIEW_QA_MIGRATION_HOLD = 'Review/QA migration: ';

export function updateItem(
  params: DispatchQueueUpdateParams,
  originator: WorkOriginator,
): QueueItem {
  if (params.sourceSelections !== undefined) {
    const errors = validateSourceSelections(params.sourceSelections);
    if (errors.length) throw new Error(errors.join(' '));
  }
  const item = queue.find((q) => q.id === params.itemId);
  if (!item) throw new Error(`Queue item not found: ${params.itemId}`);
  if (item.flowType === 'review-pr') assertReviewWorkspaceAdmissionOpen(item);
  if (item.status !== 'queued') {
    throw new Error(`Cannot update queue item ${params.itemId}: item is ${item.status}`);
  }
  if (params.reviewSequence !== undefined)
    if (params.reviewSequence) assertReviewSequence(params.reviewSequence, { maxRows: 5 });
  const nextSequence =
    params.reviewSequence === undefined ? item.reviewSequence : (params.reviewSequence ?? []);
  const nextContext =
    params.reviewSequenceContext === undefined
      ? item.reviewSequenceContext
      : (params.reviewSequenceContext ?? undefined);
  if (nextContext) parseReviewRequestContext(nextContext, nextSequence?.length ?? 0);
  if (nextSequence) assertWarmReviewContext(nextSequence, nextContext);
  if (params.reviewContext) parseReviewRequestContext(params.reviewContext, 1);
  const workflowExecution =
    item.workflowExecution && (params.slotId !== undefined || params.allowedSlots !== undefined)
      ? constrainDirectWorkflowExecution(item.workflowExecution, {
          flowType: item.flowType,
          project: item.project,
          slotId: params.slotId ?? undefined,
          allowedSlots: params.allowedSlots ?? undefined,
        })
      : item.workflowExecution;
  if (params.priority !== undefined) item.priority = params.priority;
  if (params.sourceSelections !== undefined)
    item.sourceSelections = structuredClone(params.sourceSelections);
  if (params.label !== undefined) item.label = params.label;
  if (params.slotId !== undefined) {
    item.slotId = params.slotId ?? undefined;
    item.requestedSlotId = params.slotId;
  }
  if (params.allowedSlots !== undefined) {
    assertAllowedSlots(params.allowedSlots, 'update queue dispatch');
    item.allowedSlots = normalizeAllowedSlots(params.allowedSlots);
  }
  if (workflowExecution) item.workflowExecution = workflowExecution;
  if (params.reviewSequence !== undefined) {
    if (params.reviewSequence?.length) item.reviewSequence = structuredClone(params.reviewSequence);
    else delete item.reviewSequence;
    // The dispatch cycle re-checks every migration constraint and holds the row again if one remains.
    if (item.waitingReason?.startsWith(REVIEW_QA_MIGRATION_HOLD)) delete item.waitingReason;
  }
  if (params.reviewContext !== undefined) {
    if (params.reviewContext === null) delete item.reviewContext;
    else item.reviewContext = parseReviewRequestContext(params.reviewContext, 1);
  }
  if (params.reviewSequenceContext !== undefined) {
    if (params.reviewSequenceContext === null) delete item.reviewSequenceContext;
    else
      item.reviewSequenceContext = parseReviewRequestContext(
        params.reviewSequenceContext,
        item.reviewSequence?.length ?? 0,
      );
  }
  if (item.reviewSequence) assertWarmReviewContext(item.reviewSequence, item.reviewSequenceContext);
  reauthorQueueItem(item, originator);
  schedulePersist('update');
  broadcastQueue();
  return publicQueueItem(item);
}

/**
 * Make a repaired review plan durable, then run the dispatch checks it was held by.
 * Awaited by the update RPC so a persistence or dispatch failure reaches the operator.
 */
export async function recheckRepairedReviewPlan(): Promise<void> {
  await persistQueueNow();
  await tryDispatchNext();
}

export function reorderItems(itemIds: string[], originator: WorkOriginator): QueueItem[] {
  const uniqueIds = [...new Set(itemIds)];
  if (uniqueIds.length !== itemIds.length)
    throw new Error('Cannot reorder queue: duplicate item ids');
  const queuedItems = listItems();
  const queuedIds = new Set(queuedItems.map((item) => item.id));
  for (const id of uniqueIds) {
    if (!queuedIds.has(id)) throw new Error(`Cannot reorder queue: queued item not found: ${id}`);
  }
  const submittedIds = new Set(uniqueIds);
  let submittedIndex = 0;
  const normalizedIds = queuedItems.map((item) =>
    submittedIds.has(item.id) ? uniqueIds[submittedIndex++] : item.id,
  );
  // Normalize into dense 10-point priority buckets after every drag reorder.
  // Manual numeric priority edits remain valid until the next explicit reorder.
  normalizedIds.forEach((id, index) => {
    const item = queue.find((candidate) => candidate.id === id);
    if (item?.status === 'queued') {
      item.priority = (index + 1) * 10;
      reauthorQueueItem(item, originator);
    }
  });
  schedulePersist('reorder');
  broadcastQueue();
  return listItems();
}

function broadcastQueue(): void {
  publishPlanningResources('dispatch-queue');
  _broadcast?.('queue.updated', { items: listItems() });
}

export function listItems(): QueueItem[] {
  return [...queue]
    .filter((q) => q.status === 'queued')
    .sort(
      (a, b) =>
        (a.kind === 'restore' || a.queueKind === 'restore' ? 0 : 1) -
          (b.kind === 'restore' || b.queueKind === 'restore' ? 0 : 1) ||
        a.priority - b.priority ||
        a.createdAt.localeCompare(b.createdAt),
    )
    .map(publicQueueItem);
}

export function getQueueSnapshot(options: { forRetention?: boolean } = {}): QueueRecord[] {
  return queue
    .filter((record) => {
      if (!unadmittedRestoredReviews.has(record.id)) return true;
      const pr = reviewPR(record);
      if (!pr || !reviewWorkspaceRetirementPending(pr)) {
        unadmittedRestoredReviews.delete(record.id);
        return true;
      }
      // A prior durable retirement ordered this restored row after cleanup.
      // Keep it visible and dispatch-fenced, without treating it as already admitted.
      return !options.forRetention;
    })
    .map(cloneQueueRecord);
}

export function mutateQueueItemForTests(
  itemId: string,
  mutation: (item: QueueRecord) => void,
): QueueRecord {
  if (!shouldUseIsolatedQueueFile(process.env, process.argv)) {
    throw new Error('mutateQueueItemForTests is available only in an isolated test runtime');
  }
  const item = queue.find((candidate) => candidate.id === itemId);
  if (!item) throw new Error(`Queue item not found: ${itemId}`);
  mutation(item);
  return cloneQueueRecord(item);
}

export function queueRecordOriginator(itemId: string): WorkOriginator | undefined {
  const originator = queue.find((item) => item.id === itemId)?.originator;
  return originator ? structuredClone(originator) : undefined;
}

function publicQueueItem(record: QueueRecord): QueueItem {
  const {
    pendingBacklogRefusal: _pendingBacklogRefusal,
    transportDefaulted: _transportDefaulted,
    ...item
  } = record;
  return structuredClone(item);
}

function cloneQueueRecord(record: QueueRecord): QueueRecord {
  const clone: QueueRecord = structuredClone(record);
  if (record.originator) setQueueOriginator(clone, record.originator);
  return clone;
}

/** The run.create request a dispatched queue item makes: everything the item carries, nothing more. */
export function queuedRunCreateParams(
  item: QueueItem,
  safetyTier: SafetyTier | undefined,
): RunCreateParams {
  return {
    transport: item.transport,
    nativeProfile: item.nativeProfile,
    skipPrepare: item.skipPrepare,
    flowType: item.flowType,
    project: item.project,
    ticketOrPr: item.ticketOrPr,
    familyId: item.familyId,
    parentRunId: item.parentRunId ?? undefined,
    familyRootTicketOrPr: item.familyRootTicketOrPr,
    lane: item.lane,
    variant: item.variant ?? undefined,
    taskTemplate: item.taskTemplate ? { ...item.taskTemplate } : undefined,
    executionTemplateId: item.executionTemplateId,
    sourceSelections: item.sourceSelections,
    domain: item.domain,
    app: item.app,
    prepareProfile: item.prepareProfile,
    waitPolicy: item.waitPolicy,
    slotId: item.slotId,
    reviewWorkspaceTarget: item.reviewWorkspaceTarget,
    allowedSlots: item.allowedSlots && item.allowedSlots.length > 0 ? item.allowedSlots : undefined,
    branch: item.branch ?? undefined,
    completionPolicy: item.completionPolicy,
    pipelineReview: item.pipelineReview,
    startRef: item.startRef?.requestedRef,
    startRefSource: item.startRef?.source,
    model: item.model,
    runner: item.runner,
    scripted: item.scripted,
    effort: item.effort,
    mode: item.mode,
    devInteractiveProfile: item.devInteractiveProfile,
    tags: item.tags,
    initialContext: item.initialContext,
    ticketData: item.ticketData,
    backlogItemId: item.backlogItemId,
    workGraphId: item.workGraphId,
    workNodeId: item.workNodeId,
    launchPlanId: item.launchPlanId,
    launchCandidateId: item.launchCandidateId,
    launchGroupId: item.launchGroupId,
    launchSlotPolicy: item.launchSlotPolicy,
    launchAttempt: item.launchAttempt,
    devChecklist: item.devChecklist,
    reviewPolicy: item.reviewPolicy,
    reviewMode: item.reviewMode,
    reviewValidationDepth: item.reviewValidationDepth,
    ...queuedPublicationChoice(item),
    qaProfileId: item.qaProfileId,
    qaInputs: item.qaInputs,
    reviewSequence: item.reviewSequence,
    reviewSequenceContext: item.reviewSequenceContext,
    reviewContext: item.reviewContext,
    safetyTier,
  };
}

export function buildQueuePreviewParams(item: QueueItem) {
  // Mirror buildDispatchPreviewParamsForRun: PR-bound flows pass the head
  // branch as targetBranch so findBestSlot's stale-branch penalty flips into
  // a bonus for slots already on that branch. Without this, queued review-pr
  // / pr-complete items behaved differently from direct dispatches.
  const targetBranch =
    (item.flowType === 'review-pr' || item.flowType === 'pr-complete') && item.branch
      ? item.branch
      : undefined;
  return {
    slotId: item.slotId,
    ...(item.skipPrepare ? { skipPrepare: true } : {}),
    ...(item.reviewWorkspaceTarget !== undefined
      ? { reviewWorkspaceTarget: item.reviewWorkspaceTarget }
      : {}),
    ...(item.runner !== undefined ? { runner: item.runner } : {}),
    ...(item.model !== undefined ? { model: item.model } : {}),
    ...(item.effort !== undefined ? { effort: item.effort } : {}),
    ...(item.transport !== undefined ? { transport: item.transport } : {}),
    ...(item.nativeProfile !== undefined ? { nativeProfile: item.nativeProfile } : {}),
    project: item.project,
    flowType: item.flowType,
    reviewValidationDepth: item.reviewValidationDepth,
    ...queuedPublicationChoice(item),
    ticketOrPr: item.ticketOrPr,
    familyId: item.familyId,
    lane: item.lane,
    variant: item.variant ?? null,
    mode: item.mode,
    domain: item.domain,
    executionTemplateId: item.executionTemplateId,
    ...(item.sourceSelections ? { sourceSelections: structuredClone(item.sourceSelections) } : {}),
    app: item.app,
    prepareProfile: item.prepareProfile,
    // Forward the UI-resolved allow list so the dispatcher refuses to land the
    // queued run on a machine the operator explicitly filtered out.
    allowedSlots: item.allowedSlots ?? undefined,
    targetBranch,
  };
}

/**
 * Queue/slot resource gating uses explicit operator prepare only.
 * Profile-fit may advise in dispatch preview UI; it must never stamp queue items
 * or narrow free-slot eligibility (ADR-037 advisory-only follow-up).
 */
function requiredPrepareProfileForQueueItem(item: QueueItem): string | null {
  return item.prepareProfile ?? null;
}

/** Queue ticks always use the lightweight in-memory capture: no slot resource
 * resolution and no tmux/process attribution, ever. Deterministic tests stub
 * it. */
type QueuePressureCapture = (
  machines: string[],
) => Promise<Map<string, PressureAdmissionDecision>> | Map<string, PressureAdmissionDecision>;

const defaultQueuePressureCapture: QueuePressureCapture = (machines) =>
  capturePressureAdmissionDecisionsLightweight(machines);

let queuePressureCaptureImpl: QueuePressureCapture = defaultQueuePressureCapture;

export function setQueueDispatchPressureCaptureForTests(fn?: QueuePressureCapture): void {
  queuePressureCaptureImpl = fn ?? defaultQueuePressureCapture;
}

/**
 * True when the item has free project slots but every one of them sits on a
 * pressure-rejected machine. The queue holds the item (returns null from
 * selection) instead of letting the preview resolver throw and the tick treat
 * a policy decline as a dispatch failure.
 */
export function queueItemHeldByPressure(
  slots: readonly SlotStatus[],
  project: string,
  pressureDecisions: ReadonlyMap<string, PressureAdmissionDecision>,
  allowedSlots?: readonly string[] | null,
  previewParams?: DispatchPreviewParams,
  pinned = isPinnedSlotSelection(
    previewParams ?? { allowedSlots: allowedSlots ? [...allowedSlots] : null },
  ),
): boolean {
  // Scope to the exact allow list the resolver will see (item allowlist or
  // spread-policy subset). An admitted free slot outside it must not defeat
  // the hold while every allowed slot still resolves to a rejected machine.
  const allow = allowedSlots && allowedSlots.length > 0 ? new Set(allowedSlots) : null;
  const affinityOptions = previewParams
    ? {
        ...previewParams,
        allowedSlots: allowedSlots ? [...allowedSlots] : null,
        requiredPrepareProfile: previewParams.prepareProfile,
      }
    : undefined;
  const prAffinity =
    previewParams?.flowType === 'pr-complete' || previewParams?.flowType === 'review-pr';
  const freeProjectSlots = slots.filter(
    (slot) =>
      slot.project === project &&
      (!allow || allow.has(slot.slot)) &&
      (isFreeSlot(slot) ||
        (prAffinity &&
          findAffinitySlot([slot], project, previewParams!.ticketOrPr, affinityOptions))) &&
      !validateSlotForDispatch(slot, slots, affinityOptions),
  );
  if (freeProjectSlots.length === 0) return false;
  const loads = automaticSlotLoads(pressureDecisions, undefined, pinned);
  return freeProjectSlots.every(
    (slot) =>
      pressureDecisions.get(slot.machine)?.outcome === 'rejected' ||
      loads.get(slot.machine)?.skipped,
  );
}

export async function selectQueueDispatchSlot(
  slots: SlotStatus[],
  item: QueueItem,
  deps: {
    capturePressure?: QueuePressureCapture;
    /** Pin intent of the original item when the caller narrowed `item` (ADR-054). */
    pinnedSlotSelection?: boolean;
  } = {},
): Promise<string | null> {
  const requiredPrepareProfile = requiredPrepareProfileForQueueItem(item);
  const pinned = deps.pinnedSlotSelection ?? isPinnedSlotSelection(item);
  // ADR-054: the unattended queue is the path the spec is about, so it must
  // score a park-preserved slot the same way the interactive pickers do.
  const parkPreserved = parkPreservedSlotIds(getAllRuns());
  const capturePressure = deps.capturePressure ?? queuePressureCaptureImpl;
  // No dispatchable slot at all (ready/held, allowlist-scoped): stay queued
  // WITHOUT any pressure work. A tick over a fully busy fleet must stay
  // free. Pinned items keep the resolver's explicit-slot handling.
  const allow =
    item.allowedSlots && item.allowedSlots.length > 0 ? new Set(item.allowedSlots) : null;
  const eligibleSlots = slots.filter(
    (slot) =>
      slot.project === item.project &&
      canDispatchQueuedItemToSlot(slot) &&
      (!allow || allow.has(slot.slot)),
  );
  if (!item.slotId && eligibleSlots.length === 0) return null;
  // One lightweight pressure capture per selection pass; queued automatic
  // dispatch must exclude pressure-rejected machines exactly like FIND_SLOT.
  const pressureDecisions = await capturePressure([
    ...new Set(
      (item.slotId ? slots.filter((slot) => slot.project === item.project) : eligibleSlots).map(
        (slot) => slot.machine,
      ),
    ),
  ]);
  if (
    !item.slotId &&
    queueItemHeldByPressure(
      slots,
      item.project,
      pressureDecisions,
      item.allowedSlots,
      buildQueuePreviewParams(item),
      pinned,
    )
  ) {
    console.log(
      `[dispatch-queue] holding ${item.id} (${item.project}/${item.ticketOrPr}): every allowed free machine is pressure-rejected or above the automatic load threshold`,
    );
    return null;
  }
  const { planQueuedSourceSlots } = await import('../sources/runtime.js');
  const sourcePlans = await planQueuedSourceSlots(item);
  // The queue pins the slot it picks, so it applies the project's automatic
  // selection policy (slot_selection) here rather than leaving it to FIND_SLOT.
  const project = await loadProjectConfig(item.project);
  const projectConfigs = projectConfigsFromProjects(project ? [project] : []);
  if (item.launchSlotPolicy === 'spread' && item.launchGroupId) {
    const activeSiblingSlots = new Set(
      getAllRuns()
        .filter(
          (run) =>
            run.launchGroupId === item.launchGroupId &&
            run.id !== item.runId &&
            !isTerminalRunStatus(run.status) &&
            run.slotId,
        )
        .map((run) => run.slotId as string),
    );
    if (activeSiblingSlots.size > 0) {
      const allowed = (item.allowedSlots ?? slots.map((slot) => slot.slot)).filter(
        (slotId) => !activeSiblingSlots.has(slotId),
      );
      if (allowed.length > 0) {
        if (
          queueItemHeldByPressure(
            slots,
            item.project,
            pressureDecisions,
            allowed,
            buildQueuePreviewParams(item),
            pinned,
          )
        ) {
          console.log(
            `[dispatch-queue] holding ${item.id} (${item.project}/${item.ticketOrPr}): every spread-allowed free machine is pressure-rejected or above the automatic load threshold`,
          );
          return null;
        }
        const preview = resolveDispatchPreviewFromFleet(
          { ...buildQueuePreviewParams(item), allowedSlots: allowed },
          slots,
          projectConfigs,
          {
            requiredPrepareProfile,
            pressureDecisions,
            automaticLoadPinned: pinned,
            parkPreservedSlotIds: parkPreserved,
            plans: sourcePlans,
          },
        );
        if (preview.pressureAdmission?.outcome === 'rejected') return null;
        return preview.preview.slotId;
      }
    }
  }
  const preview = resolveDispatchPreviewFromFleet(
    buildQueuePreviewParams(item),
    slots,
    projectConfigs,
    {
      requiredPrepareProfile,
      pressureDecisions,
      automaticLoadPinned: pinned,
      parkPreservedSlotIds: parkPreserved,
      plans: sourcePlans,
    },
  );
  // A pinned queue item whose machine is pressure-rejected stays queued until
  // pressure recedes; automatic selection already excluded rejected machines.
  if (preview.pressureAdmission?.outcome === 'rejected') return null;
  return preview.preview.slotId;
}

/**
 * `pinnedSlotSelection` is the declared policy's pin intent ({@link isPinnedPRExecution}).
 * Admitted `choices`, the item's written-back slotId/allowedSlots and one execution
 * group are all narrower than what the operator configured, so none of them pins.
 */
export async function selectPRQueueExecution(
  slots: SlotStatus[],
  item: QueueItem,
  choices: PRExecutionChoice[],
  pinnedSlotSelection: boolean,
): Promise<string | null> {
  const groups = new Map<string, PRSlotExecutionChoice[]>();
  for (const choice of choices.filter(
    (entry): entry is PRSlotExecutionChoice => !isPRWorkspaceExecutionChoice(entry),
  )) {
    const key = JSON.stringify([choice.runner, choice.model, choice.effort]);
    groups.set(key, [...(groups.get(key) ?? []), choice]);
  }
  let refusal: NoDispatchableSlotError | undefined;
  for (const group of groups.values()) {
    const model = group[0];
    const execution = workerModelFromSelection(model);
    const allowedSlots = [
      ...new Set(
        group
          .filter((choice) =>
            slots.some(
              (slot) =>
                slot.slot === choice.slotId && slot.enabled && canDispatchQueuedItemToSlot(slot),
            ),
          )
          .map((choice) => choice.slotId),
      ),
    ];
    if (
      !slots.some(
        (slot) =>
          allowedSlots.includes(slot.slot) &&
          slot.enabled &&
          // Runtime health is scored by the shared resolver; prepare brings cold slots up.
          canDispatchQueuedItemToSlot(slot),
      )
    )
      continue;
    const proposed = {
      ...item,
      slotId: undefined,
      allowedSlots,
      runner: model.runner,
      model: execution.model,
      effort: execution.effort ?? undefined,
    };
    let slotId: string | null;
    try {
      slotId = await selectQueueDispatchSlot(slots, proposed, { pinnedSlotSelection });
    } catch (error) {
      // A group whose slots all refuse (placement policy, an unplugged phone) must
      // not hide a later group that can dispatch.
      if (!(error instanceof NoDispatchableSlotError)) throw error;
      refusal ??= error;
      continue;
    }
    if (slotId) {
      item.allowedSlots = allowedSlots;
      item.runner = model.runner;
      item.model = execution.model;
      item.effort = execution.effort ?? undefined;
      return slotId;
    }
  }
  if (refusal) throw refusal;
  return null;
}

// ─── Auto-dispatch ───

async function selectQueuedReviewWorkspace(
  item: QueueItem,
  claim: QueueClaim,
  choices?: PRExecutionChoice[],
): Promise<boolean> {
  const originator = queueRecordOriginator(item.id);
  if (originator?.kind !== 'principal')
    throw new GatewayMethodError('AUTH_FORBIDDEN', 'Workspace review has no retained principal');
  // A delegated review is placed for its stored native owner, never its requester.
  const ownerId = item.delegatedOwnerPrincipalId ?? originator.principalId;
  const candidates = choices
    ? choices.filter(isPRWorkspaceExecutionChoice)
    : item.reviewWorkspaceTarget
      ? [
          {
            machine: item.reviewWorkspaceTarget.machine,
            runner: item.runner ?? '',
            model: item.model ?? '',
            effort: item.effort ?? null,
            mode: resolveReviewMode({ run: item }),
            transport: item.transport,
            nativeProfile: item.nativeProfile,
          },
        ]
      : [];
  if (!candidates.length)
    throw new GatewayMethodError(
      'REVIEW_WORKSPACE_NEEDS_CONFIGURATION',
      'Select an authorized review machine; static Review cannot consume a device slot',
    );
  let reason: GatewayMethodError | NodeTransportUnavailableError | undefined;
  let waitingReason: GatewayMethodError | undefined;
  for (const choice of candidates) {
    let eligible = false;
    try {
      const execution = workerModelFromSelection(choice);
      const proposed = { ...item, reviewWorkspaceTarget: { machine: choice.machine } };
      assertReviewWorkspacePlacement(proposed);
      if (isOffSlotPRRepairPlacement(proposed)) {
        await admitOffSlotRepairQueueChoice(item, choice, execution, ownerId);
        eligible = true;
        assertQueueClaimHeld(claim, 'workspace-selection');
      } else {
        const { queuedSourceCreationRequest, withSourceRequestPlanning } =
          await queuedCreatorSourcePlanning(item, originator);
        const admission = await withSourceRequestPlanning(
          {
            ...queuedSourceCreationRequest(proposed),
            runner: choice.runner,
            model: execution.model,
            effort: execution.effort ?? undefined,
            transport: choice.transport,
            nativeProfile: choice.nativeProfile,
          },
          'queue',
          async () =>
            inspectReviewWorkspaceTarget(
              {
                project: item.project,
                machine: choice.machine,
                runner: choice.runner,
                model: execution.model,
                effort: execution.effort ?? undefined,
                transport: choice.transport,
                nativeProfile: choice.nativeProfile,
              },
              ownerId,
            ),
        );
        await assertReviewNativeRunnerHealthy(
          { ...choice, model: execution.model },
          ownerId,
          admission.executionNodeId,
          undefined,
          candidates.length === 1 && item.reviewWorkspaceTarget
            ? Math.max(0, Date.parse(claim.expiresAt) - Date.now())
            : 0,
          () => assertQueueClaimHeld(claim, 'native-host-wait'),
        );
        eligible = true;
        assertQueueClaimHeld(claim, 'workspace-selection');
        assertReviewWorkspaceAdmitted(admission);
        item.executionTemplateId = admission.project.staticReview!.templateId;
      }
      item.reviewWorkspaceTarget = { machine: choice.machine };
      item.runner = choice.runner;
      item.model = execution.model;
      item.effort = execution.effort ?? undefined;
      item.transport = choice.transport;
      item.nativeProfile = choice.nativeProfile;
      return true;
    } catch (error) {
      if (!(error instanceof GatewayMethodError) && !isNodeTransportUnavailableError(error))
        throw error;
      // Each candidate is explicitly authorized. An unavailable one may yield to the next listed choice.
      if (eligible && error instanceof GatewayMethodError) waitingReason ??= error;
      reason = error;
    }
  }
  if (waitingReason ?? reason) throw waitingReason ?? reason;
  return false;
}

export function canDispatchQueuedItemToSlot(slot: SlotStatus): boolean {
  // Ghost slots (absent from live pools) fail run creation with SLOT_NOT_FOUND.
  if (slot.missingFromPool) return false;
  return slot.agent !== 'working' && (slot.lifecycle === 'ready' || slot.lifecycle === 'held');
}

export async function tryDispatchNext(): Promise<void> {
  if (dispatchInFlight || isPackAutoUpdateMaintenanceActive()) return dispatchInFlight ?? undefined;
  dispatchInFlight = withoutCleanupSignal(() =>
    runWithSystemOriginator(tryDispatchNextOnce).finally(() => {
      dispatchInFlight = null;
    }),
  );
  return dispatchInFlight;
}

function isNonRetryableEvalQueueError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return (
    message.startsWith(EVAL_TRIAL_START_VALIDATION_PREFIX) ||
    message.startsWith('Invalid candidate axes:') ||
    message.startsWith('Experiment manifest project mismatch:') ||
    message.startsWith('Existing trial has no package path:')
  );
}

/** Authorization / native-owner errors are permanent policy rejections, never transient slot waits. */
export function isNonRetryableAuthDispatchError(err: unknown): boolean {
  if (err instanceof GatewayMethodError && err.code === 'AUTH_FORBIDDEN') return true;
  if (err instanceof Error) {
    if ('code' in err && err.code === 'AUTH_FORBIDDEN') return true;
    if (err.message.includes('Native execution requires this principal to own')) return true;
  }
  return false;
}

function liveQueuedItem(itemId: string): QueueRecord | null {
  const item = queue.find((candidate) => candidate.id === itemId);
  return item?.status === 'queued' ? item : null;
}

/** Backoff for claim-loss / retry loops so a slow uncontested path cannot spin. */
let dispatchRetryBackoffMs = 0;
const pendingDispatchRetries = new Set<() => void>();
const DISPATCH_RETRY_BACKOFF_MIN_MS = 250;
const DISPATCH_RETRY_BACKOFF_MAX_MS = 30_000;

function cancelDispatchRetries(): void {
  for (const cancel of pendingDispatchRetries) cancel();
  pendingDispatchRetries.clear();
}

function resetDispatchRetryBackoff(): void {
  dispatchRetryBackoffMs = 0;
}

function scheduleDispatchRetry(reason: string): void {
  // Must run after dispatchInFlight clears (tryDispatchNextOnce finally), or the
  // retry would join the finishing promise and no-op. setTimeout(0)/setImmediate
  // both work; delay grows on repeated retries (claim-loss cliffs, busy fleet).
  const delayMs = dispatchRetryBackoffMs;
  dispatchRetryBackoffMs =
    delayMs === 0
      ? DISPATCH_RETRY_BACKOFF_MIN_MS
      : Math.min(delayMs * 2, DISPATCH_RETRY_BACKOFF_MAX_MS);
  let cancel: () => void;
  const runRetry = () => {
    pendingDispatchRetries.delete(cancel);
    tryDispatchNext().catch((err) => {
      console.error(
        `[dispatch-queue] retry after ${reason} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  };
  if (delayMs <= 0) {
    const retry = setImmediate(runRetry);
    cancel = () => clearImmediate(retry);
  } else {
    const retry = setTimeout(runRetry, delayMs);
    cancel = () => clearTimeout(retry);
  }
  pendingDispatchRetries.add(cancel);
}

function stopIfClaimLost(claim: QueueClaim, phase: string): boolean {
  // Renew if we still own holder+epoch (TTL alone is not takeover). Only a
  // revoke/reclaim that cleared ownership is a real claim loss.
  if (renewQueueClaim(claim)) return false;
  // Ownership lost — reclaim any stranded expired rows and retry with backoff.
  reclaimExpiredClaims();
  console.log(
    `[dispatch-queue] claim lost for ${claim.itemId.slice(0, 8)} after ${phase}; stopping before createRun`,
  );
  // Returning true ends this dispatch cycle (tryDispatchNextOnce returns).
  // Schedule another cycle so the reclaimed row (and siblings) get another try
  // without waiting for an external fleet/event trigger.
  scheduleDispatchRetry(`claim-loss-${phase}`);
  return true;
}

/** Keep refused migrations and all their constraints visible for operator repair. */
async function holdForReviewQaMigration(
  item: QueueItem,
  error: ReviewQaConfigurationError,
): Promise<void> {
  const reason = `${REVIEW_QA_MIGRATION_HOLD}${error.message}`;
  if (item.waitingReason === reason) return;
  item.waitingReason = reason;
  await persistQueueNow();
  broadcastQueue();
}

/**
 * Attempt to execute a single queued `kind: 'restore'` item.
 * Returns `'handled'` when the item executed (ending this dispatch cycle) or
 * `'continue'` when the loop should inspect the next item.
 */
async function tryProcessRestoreQueueItem(
  item: QueueRecord,
  slots: readonly SlotStatus[],
): Promise<'handled' | 'continue'> {
  if (!_restoreParkedRun) return 'continue';
  const runId = item.restoreRunId;
  const run = runId ? getRun(runId) : undefined;
  if (!run || isTerminalRunStatus(run.status) || !needsGateParkRestore(run)) {
    const idx = queue.findIndex((q) => q.id === item.id);
    if (idx >= 0) removeItemAtIndex(idx, 'restore-no-longer-needed');
    return 'continue';
  }
  const targetMachine = item.restoreMachineId ?? run.park?.machine;
  const preferredSlotId = run.park?.slotId ?? item.slotId;
  const compatibleFreeSlot =
    (preferredSlotId
      ? slots.find(
          (slot) =>
            slot.slot === preferredSlotId &&
            slot.project === item.project &&
            (!targetMachine || slot.machine === targetMachine) &&
            canDispatchQueuedItemToSlot(slot) &&
            isFreeSlot(slot),
        )
      : undefined) ??
    slots.find(
      (slot) =>
        slot.project === item.project &&
        (!targetMachine || slot.machine === targetMachine) &&
        canDispatchQueuedItemToSlot(slot) &&
        isFreeSlot(slot),
    );
  if (!compatibleFreeSlot) {
    const reason = `Waiting for a compatible free slot${targetMachine ? ` on ${targetMachine}` : ''} to restore run ${run.id.slice(0, 8)}`;
    if (item.waitingReason !== reason) {
      item.waitingReason = reason;
      schedulePersist('restore-slot-wait');
      broadcastQueue();
    }
    return 'continue';
  }
  const machineToCheck = targetMachine ?? compatibleFreeSlot.machine;
  const pressureDecisions = await queuePressureCaptureImpl([machineToCheck]);
  if (pressureDecisions.get(machineToCheck)?.outcome === 'rejected') {
    const reason = `Holding restore for ${run.id.slice(0, 8)}: machine '${machineToCheck}' is under sustained pressure`;
    if (item.waitingReason !== reason) {
      item.waitingReason = reason;
      schedulePersist('restore-pressure-wait');
      broadcastQueue();
    }
    return 'continue';
  }
  const holderId = `restore-${randomUUID()}`;
  const claim = claimQueueItem(item.id, holderId);
  if (!claim) return 'continue';
  delete item.waitingReason;
  try {
    const outcome = await _restoreParkedRun(item, claim);
    if (outcome.ok) {
      resetDispatchRetryBackoff();
      const idx = queue.findIndex((q) => q.id === item.id);
      if (idx >= 0) {
        queue.splice(idx, 1);
        schedulePersist('restore-complete');
        broadcastQueue();
      }
      return 'handled';
    }
    if (outcome.retryable) {
      if (releaseQueueClaim(claim, { quiet: true })) {
        item.waitingReason = outcome.reason ?? 'Waiting for a compatible slot to free up';
        schedulePersist('restore-retryable-wait');
        broadcastQueue();
      }
      return 'continue';
    }
    // Non-retryable refusal (e.g. workspace diverged): drop queue item while the
    // executor has cleared `restorePending` and preserved `restoreRefusal`.
    const idx = queue.findIndex((q) => q.id === item.id);
    if (idx >= 0) {
      queue.splice(idx, 1);
      schedulePersist('restore-refused-drop');
      broadcastQueue();
    }
    console.warn(
      `[dispatch-queue] dropped non-retryable restore ${item.id.slice(0, 8)} for ${run.id.slice(0, 8)}: ${outcome.reason ?? outcome.code ?? 'refused'}`,
    );
    return 'continue';
  } catch (error) {
    if (releaseQueueClaim(claim, { quiet: true })) {
      item.waitingReason = error instanceof Error ? error.message : String(error);
      schedulePersist('restore-error');
      broadcastQueue();
    }
    console.error(
      `[dispatch-queue] deferred restore failed for ${item.id.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 'continue';
  }
}

async function tryDispatchNextOnce(readDefault = reviewDefaultTransportReader()): Promise<void> {
  if (!_broadcast || (!_createAndStartRun && !_restoreParkedRun)) return;

  // Expired claims leave status=dispatching but are no longer held — reset so
  // listItems can see them again without waiting for a gateway restart.
  reclaimExpiredClaims();

  const pending = listItems();
  if (pending.length === 0) return;
  beginGoalAdmissionPass();

  const fleet = await loadFleetStatus();

  for (const pendingItem of pending) {
    const item = liveQueuedItem(pendingItem.id);
    if (!item || isQueueCapHeld(item, queue, { schedulePersist, broadcastQueue })) continue;
    if (isRestoreQueueItem(item)) {
      const outcome = await tryProcessRestoreQueueItem(item, fleet.slots);
      if (outcome === 'handled') return;
      continue;
    }
    if (!_createAndStartRun) continue;
    try {
      if (item.reviewSequence) assertReviewSequence(item.reviewSequence, { maxRows: 5 });
    } catch (error) {
      if (!(error instanceof ReviewQaConfigurationError)) throw error;
      // A queued legacy live review loop needs an operator choice: dispatch.queue.update replaces
      // the plan in place, or the operator removes the row and requests QA.
      await holdForReviewQaMigration(item, error);
      continue;
    }
    const { sourceAuthority } = await import('../sources/runtime.js');
    if (!sourceAuthority() && (item.flowType === 'review-pr' || item.flowType === 'qa')) {
      const project = await loadProjectConfig(item.project);
      if (liveQueuedItem(item.id) !== item) continue;
      try {
        const migrated = migrateQueuedReviewQa(item, project?.qa, project?.workflowDefaults);
        const repaired = item.waitingReason?.startsWith(REVIEW_QA_MIGRATION_HOLD) === true;
        if (repaired) delete item.waitingReason;
        if (migrated || repaired) {
          await persistQueueNow();
          broadcastQueue();
        }
      } catch (error) {
        if (!(error instanceof ReviewQaConfigurationError)) throw error;
        await holdForReviewQaMigration(item, error);
        continue;
      }
      if (liveQueuedItem(item.id) !== item) continue;
    }
    let prChoices: PRExecutionChoice[] | undefined;
    let prPinned = false;
    if (item.workflowExecution) {
      try {
        const [bound] = await bindPRExecutionProfilesToPool([item.workflowExecution]);
        prChoices = await reviewExecutionChoices(bound, readDefault);
        if (liveQueuedItem(item.id) !== item) continue;
        prPinned = isPinnedPRExecution(prChoices);
      } catch (error) {
        if (!(error instanceof GatewayMethodError)) throw error;
        if (liveQueuedItem(item.id) !== item) continue;
        if (item.waitingReason !== error.message) {
          item.waitingReason = error.message;
          schedulePersist('workflow-pool-configuration');
          broadcastQueue();
        }
        continue;
      }
    }
    if (item.prWork) {
      const admission = await runWithWorkOriginator(
        queueRecordOriginator(item.id) ?? { kind: 'system' },
        () => withPassReviewDefault(readDefault, () => preparePRQueueAdmission(item)),
      );
      if (!liveQueuedItem(item.id)) continue;
      if (!admission.ready) {
        if (item.waitingReason !== admission.reason) {
          item.waitingReason = admission.reason;
          schedulePersist('pr-admission-wait');
          broadcastQueue();
        }
        continue;
      }
      prChoices = admission.choices;
      prPinned = admission.pinnedSlotSelection;
    }

    // Claim exclusively before any further await that commits us to this row.
    // A concurrent cancel/reclaim revokes the claim; we re-validate after every
    // await and stop before createRun rather than acting on a detached object.
    // Quiet until slot eligibility is known — avoids 2N full-queue writes +
    // queue.updated events per tryDispatchNext tick when the fleet is busy.
    const holderId = `dispatch-${randomUUID()}`;
    const claim = claimQueueItem(item.id, holderId, { quiet: true });
    if (!claim) continue;

    const { queuedSourceCreationRequest } = await import('../sources/runtime.js');
    if (item.requestedSlotId === undefined) item.requestedSlotId = null;
    // A failed create leaves the last placement on the item. Retry from caller intent.
    item.slotId = item.requestedSlotId ?? undefined;
    const callerRequest = queuedSourceCreationRequest(item);
    if (stopIfClaimLost(claim, 'source-caller-capture')) return;
    let slot: SlotStatus | undefined;
    let workspaceSelected = false;
    try {
      if (
        (item.flowType === 'review-pr' && item.reviewValidationDepth !== 'full-live') ||
        item.reviewWorkspaceTarget
      ) {
        workspaceSelected = await selectQueuedReviewWorkspace(item, claim, prChoices);
      } else {
        const selectionSlots = prChoices ? (await loadFleetStatus()).slots : fleet.slots;
        const slotId = prChoices
          ? await selectPRQueueExecution(selectionSlots, item, prChoices, prPinned)
          : await selectQueueDispatchSlot(selectionSlots, item);
        slot = selectionSlots.find((s) => s.slot === slotId);
      }
      if (stopIfClaimLost(claim, 'slot-selection')) return;
    } catch (error) {
      item.waitingReason = error instanceof Error ? error.message : String(error);
      schedulePersist('execution-selection-wait');
      broadcastQueue();
      releaseQueueClaim(claim, { quiet: true });
      console.debug(
        `[dispatch-queue] skipping queued item ${item.id.slice(0, 8)}: ${(error as Error).message}`,
      );
      continue;
    }

    if (!workspaceSelected && (!slot || !canDispatchQueuedItemToSlot(slot))) {
      if (
        item.prWork &&
        item.waitingReason !== 'Waiting for an allowed slot and model to become available'
      ) {
        item.waitingReason = 'Waiting for an allowed slot and model to become available';
        schedulePersist('pr-slot-wait');
        broadcastQueue();
      }
      releaseQueueClaim(claim, { quiet: true });
      continue;
    }
    if (stopIfClaimLost(claim, 'slot-eligibility')) return;

    if (slot) item.slotId = slot.slot;
    delete item.waitingReason;
    // Promote the quiet claim: one durable write + broadcast for the real dispatch.
    renewQueueClaim(claim);
    schedulePersist('mark-dispatching');
    broadcastQueue();
    console.log(
      `[dispatch-queue] auto-dispatching ${item.id.slice(0, 8)} → ${workspaceSelected ? `workspace on ${item.reviewWorkspaceTarget!.machine}` : `slot ${slot!.slot}`}`,
    );

    // Re-validate + renew before entering createAndStartRun so long pre-create
    // work cannot expire an uncontested claim; callback re-validates again
    // immediately before the durable createRun / evalTrialStart call.
    if (!renewQueueClaim(claim)) {
      if (stopIfClaimLost(claim, 'pre-createAndStartRun')) return;
      return;
    }

    try {
      await _createAndStartRun(item, claim, callerRequest);
      resetDispatchRetryBackoff();
      // Defensive: createAndStartRun normally drops the row via removeQueueItemInternalNow
      // after durable create. If the callback did not drop it, remove here so a
      // successful handoff never leaves a dispatching row for requeue.
      const idx = queue.findIndex((q) => q.id === item.id);
      if (idx >= 0) {
        queue.splice(idx, 1);
        schedulePersist('auto-dispatch-success');
        broadcastQueue();
      }
    } catch (err) {
      if (err instanceof QueueClaimLostError) {
        console.log(`[dispatch-queue] ${err.message}`);
        reclaimExpiredClaims();
        scheduleDispatchRetry('queue-claim-lost-error');
        return;
      }
      const isStartRef = isStartRefPolicyError(err);
      const isEvalInvalid = item.queueKind === 'eval-cell' && isNonRetryableEvalQueueError(err);
      const isAuthForbidden = isNonRetryableAuthDispatchError(err);
      if (isStartRef || isEvalInvalid || isAuthForbidden) {
        // Defense-in-depth: addItem validates startRef, native ownership, and eval queue shape
        // before persistence, but queued JSON or principal posture can change before dispatch.
        // Cancel non-retryable items loudly instead of head-of-line retry loops.
        // Ownership match is enough (TTL alone is not takeover).
        const errorMessage = err instanceof Error ? err.message : String(err);
        if (renewQueueClaim(claim)) {
          item.status = 'cancelled';
          item.waitingReason = errorMessage;
          item.runId = undefined;
          clearClaimFields(item);
          const pendingRefusal: PendingBacklogDispatchRefusal | undefined =
            isAuthForbidden && item.backlogItemId
              ? {
                  backlogItemId: item.backlogItemId,
                  queueItemId: item.id,
                  ...(item.launchPlanId ? { launchPlanId: item.launchPlanId } : {}),
                  ...(item.launchCandidateId ? { launchCandidateId: item.launchCandidateId } : {}),
                  reason: errorMessage,
                }
              : undefined;
          if (pendingRefusal) {
            item.pendingBacklogRefusal = pendingRefusal;
          }
          const persistReason = isStartRef
            ? 'auto-dispatch-start-ref-policy-failure'
            : isAuthForbidden
              ? 'auto-dispatch-auth-forbidden'
              : 'auto-dispatch-eval-policy-failure';
          console.error(
            `[dispatch-queue] cancelling non-retryable queued item ${item.id.slice(0, 8)}: ${errorMessage}`,
          );
          if (pendingRefusal) {
            // Persist queue cancellation + pending refusal first; settle backlog off
            // dispatchInFlight so unrelated queued items never wait behind backlog I/O.
            const queuePersisted = enqueuePersist(persistReason);
            broadcastQueue();
            enqueueBacklogRefusalSettlement(pendingRefusal, queuePersisted);
          } else {
            schedulePersist(persistReason);
            broadcastQueue();
          }
        }
        // Advance immediately to the next queued item so a cancelled row does not
        // stall unrelated work behind it until the next external fleet event.
        continue;
      }
      // createRun may have produced an in-memory Run and stamped runId before a
      // later await failed. Only drop the row when the Run is durable on disk —
      // otherwise requeue and purge the memory-only orphan so retry can create.
      if (item.runId) {
        const partial = getRun(item.runId);
        if (partial) {
          const durable = existsSync(runRecordPath(partial.id));
          if (durable) {
            const stillPresent = queue.some((q) => q.id === item.id);
            if (stillPresent) {
              await removeQueueItemInternalNow(item.id, 'dispatch-create-partial');
            }
            console.error(
              `[dispatch-queue] auto-dispatch partial create for ${item.id.slice(0, 8)} ` +
                `(durable run ${item.runId.slice(0, 8)} kept, queue row dropped): ${(err as Error).message}`,
            );
            return;
          }
          // Memory-only orphan: hard-discard (no analytics gate) so a retry
          // cannot leave a second Run in the map while the row is requeued.
          const orphanId = partial.id;
          await discardUndurableRun(orphanId);
          if (!releaseQueueClaim(claim) && queue.some((q) => q.id === item.id)) {
            item.status = 'queued';
            item.runId = undefined;
            clearClaimFields(item);
            schedulePersist('release-memory-only-create');
            broadcastQueue();
          }
          console.error(
            `[dispatch-queue] auto-dispatch memory-only create for ${item.id.slice(0, 8)} ` +
              `(orphan ${orphanId.slice(0, 8)} purged, row requeued): ${(err as Error).message}`,
          );
          return;
        }
      }
      // Revert to queued on failure when we still own the claim and no Run exists.
      if (releaseQueueClaim(claim, { quiet: true })) {
        item.waitingReason = err instanceof Error ? err.message : String(err);
        schedulePersist('auto-dispatch-failure');
        broadcastQueue();
      }
      console.error(
        `[dispatch-queue] auto-dispatch failed for ${item.id.slice(0, 8)}: ${(err as Error).message}`,
      );
    }

    // Only dispatch one at a time per cycle
    return;
  }
}
